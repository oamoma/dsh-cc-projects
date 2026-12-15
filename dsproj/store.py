"""On-disk storage for projects, sessions (coordinator + threads), memory and files.

Layout under ``$DSPROJ_HOME`` (default ``~/.dsproj``)::

    projects/<slug>/
        project.json                 name, instructions, workdir
        memory/MEMORY.md             memory index (+ one .md per subject)
        files/                       shared project files, outlive threads
        sessions/coordinator/        the project chat
        sessions/<thread-id>/
            meta.json                title, state, timestamps, inbox cursor
            history.jsonl            model-facing message history
            transcript.jsonl         user-visible messages
            inbox.jsonl              events waiting to wake this session

All writes go through a per-project file lock so that several threads (or
several processes) can work on one project at the same time.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

try:  # POSIX advisory locks; on other platforms locking is in-process only
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]

import threading

COORDINATOR = "coordinator"
THREAD_STATES = ("working", "blocked", "review_ready", "done", "failed", "stopped")
MEMORY_DOC_LIMIT = 16 * 1024
_proc_locks: dict[str, tuple] = {}
_proc_locks_guard = threading.Lock()


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def home() -> Path:
    return Path(os.environ.get("DSPROJ_HOME", Path.home() / ".dsproj")).expanduser()


def slugify(name: str) -> str:
    s = re.sub(r"[^\w-]+", "-", name.strip().lower(), flags=re.UNICODE).strip("-")
    return s or "project"


def new_id(prefix: str) -> str:
    return f"{prefix}_{time.strftime('%y%m%d')}{secrets.token_hex(4)}"


def version_of(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:12]


def atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def append_jsonl(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            out.append(json.loads(line))
    return out


def safe_join(root: Path, rel: str) -> Path:
    """Resolve ``rel`` inside ``root``; refuse anything that escapes it."""
    rel = rel.lstrip("/")
    p = (root / rel).resolve()
    r = root.resolve()
    if p != r and r not in p.parents:
        raise ValueError(f"path escapes its folder: {rel}")
    return p


class StoreError(Exception):
    pass


class VersionConflict(StoreError):
    def __init__(self, path: str, current: str | None, content: str | None):
        super().__init__(f"version conflict on {path}: live version is {current}")
        self.current = current
        self.content = content


# --------------------------------------------------------------------------- memory


class MemoryStore:
    """Project memory: markdown documents with optimistic version tokens."""

    def __init__(self, root: Path, lock):
        self.root = root
        self._lock = lock
        root.mkdir(parents=True, exist_ok=True)
        idx = root / "MEMORY.md"
        if not idx.exists():
            atomic_write(idx, "# Project memory index\n")

    def _path(self, path: str) -> Path:
        p = safe_join(self.root, path)
        if p.suffix != ".md":
            raise StoreError("memory documents must end in .md")
        return p

    def list(self, prefix: str = "", preview: bool = False) -> list[dict]:
        out = []
        for p in sorted(self.root.rglob("*.md")):
            rel = "/" + p.relative_to(self.root).as_posix()
            if not rel.startswith("/" + prefix.lstrip("/")):
                continue
            st = p.stat()
            item: dict[str, Any] = {
                "path": rel,
                "size": st.st_size,
                "updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime)),
            }
            if preview:
                item["preview"] = _preview(p.read_text(encoding="utf-8"))
            out.append(item)
        return out

    def read(self, path: str) -> dict:
        p = self._path(path)
        if not p.exists():
            raise StoreError(f"no memory document at {path}")
        text = p.read_text(encoding="utf-8")
        return {"path": path, "content": text, "version": version_of(text)}

    def write(self, path: str, content: str, if_version: str) -> str:
        if not content.strip():
            raise StoreError("empty content")
        if len(content.encode()) > MEMORY_DOC_LIMIT:
            raise StoreError(f"document over {MEMORY_DOC_LIMIT} bytes")
        p = self._path(path)
        with self._lock():
            self._check(p, path, if_version)
            atomic_write(p, content)
        return version_of(content)

    def str_replace(self, path: str, old: str, new: str, if_version: str) -> str:
        p = self._path(path)
        with self._lock():
            text = self._check(p, path, if_version)
            if text is None:
                raise StoreError(f"no memory document at {path}")
            n = text.count(old)
            if n != 1:
                raise StoreError(f"old_str matched {n} times; it must match exactly once")
            text = text.replace(old, new)
            atomic_write(p, text)
        return version_of(text)

    def append(self, path: str, content: str, if_version: str) -> str:
        p = self._path(path)
        with self._lock():
            text = self._check(p, path, if_version) or ""
            text = (text.rstrip("\n") + "\n" + content) if text else content
            if len(text.encode()) > MEMORY_DOC_LIMIT:
                raise StoreError(f"document would exceed {MEMORY_DOC_LIMIT} bytes")
            atomic_write(p, text)
        return version_of(text)

    def delete(self, path: str) -> None:
        p = self._path(path)
        if p.name == "MEMORY.md" and p.parent == self.root:
            raise StoreError("the index cannot be deleted")
        with self._lock():
            if p.exists():
                p.unlink()

    def index(self) -> str:
        return (self.root / "MEMORY.md").read_text(encoding="utf-8")

    def _check(self, p: Path, path: str, if_version: str) -> str | None:
        if p.exists():
            text = p.read_text(encoding="utf-8")
            cur = version_of(text)
            if if_version != cur:
                raise VersionConflict(path, cur, text)
            return text
        if if_version != "new":
            raise VersionConflict(path, None, None)
        return None


def _preview(text: str) -> str:
    m = re.search(r"^description:\s*(.+)$", text, re.M)
    if m:
        return m.group(1).strip()
    for line in text.splitlines():
        if line.strip() and line.strip() != "---":
            return line.strip()[:120]
    return ""


# --------------------------------------------------------------------------- sessions


@dataclass
class Session:
    project: "Project"
    id: str

    @property
    def dir(self) -> Path:
        return self.project.dir / "sessions" / self.id

    @property
    def is_coordinator(self) -> bool:
        return self.id == COORDINATOR

    # meta ---------------------------------------------------------------
    def meta(self) -> dict:
        p = self.dir / "meta.json"
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}

    def update_meta(self, **changes: Any) -> dict:
        with self.project.lock():
            m = self.meta()
            m.update(changes)
            m["updated"] = now()
            atomic_write(self.dir / "meta.json", json.dumps(m, ensure_ascii=False, indent=2))
            return m

    def reopen(self) -> None:
        """Back to working because new input arrived. Remembers a finished state, so the
        runtime can return to it when the model answers without setting a state."""
        prev = self.state
        if prev in ("done", "review_ready"):
            self.update_meta(state="working", settled=prev)
        elif prev != "working":
            self.update_meta(state="working", settled=None)

    @property
    def title(self) -> str:
        return self.meta().get("title", self.id)

    @property
    def state(self) -> str:
        return self.meta().get("state", "working")

    # history (model-facing) ----------------------------------------------
    def history(self) -> list[dict]:
        return read_jsonl(self.dir / "history.jsonl")

    def add_history(self, msg: dict) -> None:
        append_jsonl(self.dir / "history.jsonl", msg)

    # transcript (user-visible) -------------------------------------------
    def transcript(self) -> list[dict]:
        return read_jsonl(self.dir / "transcript.jsonl")

    def post(self, author: str, text: str, **extra: Any) -> dict:
        entry = {"id": new_id("msg"), "author": author, "text": text, "ts": now(), **extra}
        append_jsonl(self.dir / "transcript.jsonl", entry)
        return entry

    # inbox ----------------------------------------------------------------
    def deliver(self, kind: str, text: str, sender: str, **extra: Any) -> dict:
        """Queue an event that will wake this session."""
        ev = {"id": new_id("ev"), "kind": kind, "from": sender, "text": text, "ts": now(), **extra}
        with self.project.lock():
            append_jsonl(self.dir / "inbox.jsonl", ev)
        return ev

    def take_pending(self) -> list[dict]:
        """Return undelivered inbox events and advance the cursor."""
        with self.project.lock():
            events = read_jsonl(self.dir / "inbox.jsonl")
            cursor = self.meta().get("inbox_cursor", 0)
            pending = events[cursor:]
            if pending:
                self.update_meta(inbox_cursor=len(events))
            return pending

    def has_pending(self) -> bool:
        events = read_jsonl(self.dir / "inbox.jsonl")
        return len(events) > self.meta().get("inbox_cursor", 0)


# --------------------------------------------------------------------------- project


class Project:
    def __init__(self, path: Path):
        self.dir = path
        if not (path / "project.json").exists():
            raise StoreError(f"no project at {path}")
        self.memory = MemoryStore(path / "memory", self.lock)
        (path / "files").mkdir(exist_ok=True)

    # creation / lookup ----------------------------------------------------
    @classmethod
    def create(cls, name: str, instructions: str = "", workdir: str | None = None,
               root: Path | None = None) -> "Project":
        root = root or home() / "projects"
        slug = slugify(name)
        path = root / slug
        if path.exists():
            raise StoreError(f"project {slug!r} already exists")
        path.mkdir(parents=True)
        cfg = {
            "id": new_id("proj"),
            "slug": slug,
            "name": name,
            "instructions": instructions,
            "workdir": str(Path(workdir).expanduser().resolve()) if workdir else None,
            "created": now(),
        }
        atomic_write(path / "project.json", json.dumps(cfg, ensure_ascii=False, indent=2))
        proj = cls(path)
        coord = proj.session(COORDINATOR)
        coord.update_meta(title="Project chat", state="working", created=now(), kind="coordinator")
        return proj

    @classmethod
    def open(cls, slug: str, root: Path | None = None) -> "Project":
        return cls((root or home() / "projects") / slug)

    @classmethod
    def list_all(cls, root: Path | None = None) -> list["Project"]:
        root = root or home() / "projects"
        if not root.exists():
            return []
        return [cls(p) for p in sorted(root.iterdir()) if (p / "project.json").exists()]

    # config -----------------------------------------------------------------
    @property
    def config(self) -> dict:
        return json.loads((self.dir / "project.json").read_text(encoding="utf-8"))

    def update_config(self, **changes: Any) -> dict:
        with self.lock():
            cfg = self.config
            cfg.update(changes)
            atomic_write(self.dir / "project.json", json.dumps(cfg, ensure_ascii=False, indent=2))
            return cfg

    @property
    def name(self) -> str:
        return self.config["name"]

    @property
    def slug(self) -> str:
        return self.dir.name

    @property
    def files_dir(self) -> Path:
        return self.dir / "files"

    @property
    def workdir(self) -> Path:
        wd = self.config.get("workdir")
        return Path(wd) if wd else self.files_dir

    # locking ---------------------------------------------------------------
    @contextlib.contextmanager
    def lock(self) -> Iterator[None]:
        """Re-entrant lock: in-process RLock plus a POSIX file lock across processes."""
        key = str(self.dir.resolve())
        with _proc_locks_guard:
            rl, local = _proc_locks.setdefault(key, (threading.RLock(), threading.local()))
        with rl:
            depth = getattr(local, "depth", 0)
            local.depth = depth + 1
            try:
                if depth == 0 and fcntl is not None:
                    with open(self.dir / ".lock", "a") as fh:
                        fcntl.flock(fh, fcntl.LOCK_EX)
                        try:
                            yield
                        finally:
                            fcntl.flock(fh, fcntl.LOCK_UN)
                else:
                    yield
            finally:
                local.depth = depth

    # sessions ----------------------------------------------------------------
    def session(self, sid: str) -> Session:
        s = Session(self, sid)
        s.dir.mkdir(parents=True, exist_ok=True)
        return s

    @property
    def coordinator(self) -> Session:
        return self.session(COORDINATOR)

    def create_thread(self, title: str, created_by: str = COORDINATOR) -> Session:
        tid = new_id("thr")
        s = self.session(tid)
        s.update_meta(title=title, state="working", created=now(), created_by=created_by,
                      kind="thread")
        return s

    def get_thread(self, tid: str) -> Session:
        p = self.dir / "sessions" / tid
        if tid == COORDINATOR or not (p / "meta.json").exists():
            raise StoreError(f"no thread {tid}")
        return Session(self, tid)

    def threads(self, state: str | None = None) -> list[Session]:
        out = []
        sdir = self.dir / "sessions"
        for p in sdir.iterdir() if sdir.exists() else []:
            if p.name == COORDINATOR or not (p / "meta.json").exists():
                continue
            s = Session(self, p.name)
            if state and s.state != state:
                continue
            out.append(s)
        out.sort(key=lambda s: s.meta().get("updated", ""), reverse=True)
        return out
