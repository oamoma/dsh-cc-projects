"""Tools the model can call. Each tool is a JSON-schema function plus a handler.

Groups:
    workspace   read/write/edit files, list folders, run shell commands
    memory      project memory shared by every session of the project
    coordinator start, list, read and message threads; edit project instructions
    thread      message the coordinator or another thread, set the thread's state
"""
from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from .store import THREAD_STATES, StoreError, VersionConflict

if TYPE_CHECKING:
    from .runtime import Runtime
    from .store import Project, Session

MAX_OUTPUT = 30_000


@dataclass
class ToolContext:
    project: "Project"
    session: "Session"
    runtime: "Runtime"
    state_set: bool = False  # the model called set_thread_state in this turn


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict
    handler: Callable[..., str]

    def schema(self) -> dict:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }


def _obj(props: dict, required: list[str] | None = None) -> dict:
    return {"type": "object", "properties": props, "required": required or [],
            "additionalProperties": False}


S = {"type": "string"}
I = {"type": "integer"}
B = {"type": "boolean"}


def _clip(text: str) -> str:
    if len(text) <= MAX_OUTPUT:
        return text
    return text[:MAX_OUTPUT] + f"\n... [{len(text) - MAX_OUTPUT} more characters cut]"


def _resolve(ctx: ToolContext, path: str) -> Path:
    p = Path(path).expanduser()
    return p if p.is_absolute() else (ctx.project.workdir / p)


# --------------------------------------------------------------------------- workspace


def read_file(ctx: ToolContext, path: str, offset: int = 1, limit: int = 2000) -> str:
    p = _resolve(ctx, path)
    if not p.is_file():
        return f"error: no file at {p}"
    lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
    start = max(offset, 1) - 1
    chunk = lines[start:start + limit]
    body = "\n".join(f"{i + start + 1:6}\t{line}" for i, line in enumerate(chunk))
    more = len(lines) - (start + len(chunk))
    if more > 0:
        body += f"\n... [{more} more lines; read on with offset={start + len(chunk) + 1}]"
    return _clip(body or "(empty file)")


def write_file(ctx: ToolContext, path: str, content: str) -> str:
    p = _resolve(ctx, path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    return f"wrote {len(content)} characters to {p}"


def edit_file(ctx: ToolContext, path: str, old_text: str, new_text: str,
              replace_all: bool = False) -> str:
    p = _resolve(ctx, path)
    if not p.is_file():
        return f"error: no file at {p}"
    text = p.read_text(encoding="utf-8")
    n = text.count(old_text)
    if n == 0:
        return "error: old_text not found"
    if n > 1 and not replace_all:
        return f"error: old_text matches {n} places; add context or set replace_all"
    p.write_text(text.replace(old_text, new_text), encoding="utf-8")
    return f"replaced {n if replace_all else 1} occurrence(s) in {p}"


def list_dir(ctx: ToolContext, path: str = ".") -> str:
    p = _resolve(ctx, path)
    if not p.is_dir():
        return f"error: no folder at {p}"
    rows = []
    for c in sorted(p.iterdir()):
        rows.append(c.name + ("/" if c.is_dir() else ""))
    return "\n".join(rows) or "(empty)"


def bash(ctx: ToolContext, command: str, timeout: int = 120) -> str:
    try:
        r = subprocess.run(command, shell=True, cwd=ctx.project.workdir, capture_output=True,
                           text=True, timeout=min(max(timeout, 1), 600))
    except subprocess.TimeoutExpired:
        return f"error: timed out after {timeout}s"
    out = r.stdout + (("\n[stderr]\n" + r.stderr) if r.stderr else "")
    return _clip(f"exit code {r.returncode}\n{out}")


# --------------------------------------------------------------------------- memory


def _conflict(e: VersionConflict) -> str:
    if e.current is None:
        return "error: no document there yet; pass if_version='new' to create it"
    return (f"error: stale if_version. Live version is {e.current}. Current content:\n"
            f"{e.content}")


def memory_list(ctx: ToolContext, path_prefix: str = "/", include_preview: bool = False) -> str:
    return json.dumps(ctx.project.memory.list(path_prefix, include_preview), ensure_ascii=False)


def memory_read(ctx: ToolContext, path: str) -> str:
    try:
        d = ctx.project.memory.read(path)
    except StoreError as e:
        return f"error: {e}"
    return f"[version: {d['version']}]\n{d['content']}"


def memory_write(ctx: ToolContext, path: str, content: str, if_version: str) -> str:
    try:
        v = ctx.project.memory.write(path, content, if_version)
    except VersionConflict as e:
        return _conflict(e)
    except (StoreError, ValueError) as e:
        return f"error: {e}"
    return f"wrote {path} [version: {v}]"


def memory_str_replace(ctx: ToolContext, path: str, old_str: str, new_str: str,
                       if_version: str) -> str:
    try:
        v = ctx.project.memory.str_replace(path, old_str, new_str, if_version)
    except VersionConflict as e:
        return _conflict(e)
    except (StoreError, ValueError) as e:
        return f"error: {e}"
    return f"edited {path} [version: {v}]"


def memory_append(ctx: ToolContext, path: str, content: str, if_version: str) -> str:
    try:
        v = ctx.project.memory.append(path, content, if_version)
    except VersionConflict as e:
        return _conflict(e)
    except (StoreError, ValueError) as e:
        return f"error: {e}"
    return f"appended to {path} [version: {v}]"


def memory_delete(ctx: ToolContext, path: str) -> str:
    try:
        ctx.project.memory.delete(path)
    except (StoreError, ValueError) as e:
        return f"error: {e}"
    return f"deleted {path}"


# --------------------------------------------------------------------------- threads


def _thread_row(s: "Session") -> dict:
    m = s.meta()
    return {"thread_id": s.id, "title": m.get("title"), "state": m.get("state"),
            "updated": m.get("updated")}


def start_thread(ctx: ToolContext, title: str, instructions: str,
                 cite_user_messages: list[str] | None = None) -> str:
    t = ctx.project.create_thread(title, created_by=ctx.session.id)
    cited = _cite(ctx, cite_user_messages)
    t.deliver("spawn", instructions, sender=ctx.session.id, cited=cited)
    ctx.runtime.notify_started(t)
    return json.dumps({"thread_id": t.id, "title": title, "state": "working"})


def list_threads(ctx: ToolContext, state: str | None = None) -> str:
    return json.dumps([_thread_row(s) for s in ctx.project.threads(state)], ensure_ascii=False)


def read_thread(ctx: ToolContext, thread_id: str, limit: int = 20) -> str:
    try:
        s = ctx.project.coordinator if thread_id == "coordinator" else ctx.project.get_thread(thread_id)
    except StoreError as e:
        return f"error: {e}"
    msgs = s.transcript()[-limit:]
    return json.dumps({"thread": _thread_row(s) if not s.is_coordinator else {"thread_id": "coordinator"},
                       "messages": msgs}, ensure_ascii=False)


def message_thread(ctx: ToolContext, thread_id: str, text: str,
                   cite_user_messages: list[str] | None = None) -> str:
    try:
        t = ctx.project.get_thread(thread_id)
    except StoreError as e:
        return f"error: {e}"
    if t.id == ctx.session.id:
        return "error: cannot message yourself"
    if t.state in ("done", "failed", "stopped"):
        t.reopen()
    t.deliver("relay", text, sender=ctx.session.id, cited=_cite(ctx, cite_user_messages))
    return f"delivered to {thread_id}"


def message_coordinator(ctx: ToolContext, text: str,
                        cite_user_messages: list[str] | None = None) -> str:
    ctx.project.coordinator.deliver("relay", text, sender=ctx.session.id,
                                    cited=_cite(ctx, cite_user_messages))
    return "delivered to coordinator"


def set_thread_state(ctx: ToolContext, state: str, summary: str = "") -> str:
    if state not in THREAD_STATES:
        return f"error: state must be one of {THREAD_STATES}"
    ctx.session.update_meta(state=state, settled=state if state in ("done", "review_ready") else None)
    ctx.state_set = True
    if state in ("done", "blocked", "review_ready", "failed"):
        ctx.project.coordinator.deliver(
            "thread_update", summary or f"thread is now {state}", sender=ctx.session.id,
            thread_title=ctx.session.title, state=state)
    return f"state set to {state}"


def rename_thread(ctx: ToolContext, title: str) -> str:
    ctx.session.update_meta(title=title)
    return f"renamed to {title}"


def update_project_instructions(ctx: ToolContext, instructions: str) -> str:
    ctx.project.update_config(instructions=instructions)
    return "project instructions updated; new sessions and later turns will use them"


def _cite(ctx: ToolContext, ids: list[str] | None) -> list[dict]:
    """Copy the user's own messages (by id) from the caller's transcript."""
    if not ids:
        return []
    want = set(ids)
    out = []
    for m in ctx.session.transcript():
        if m["id"] in want and m.get("author") == "user":
            out.append({"id": m["id"], "text": m["text"], "ts": m["ts"]})
    return out


# --------------------------------------------------------------------------- registry

_MEMORY_PATH = {**S, "description": "Path inside project memory, e.g. /topics/api.md"}
_VERSION = {**S, "description": "Version token from your last read/write, or 'new'"}
_CITE = {"type": "array", "items": S,
         "description": "Ids of the user's messages to attach verbatim"}

WORKSPACE = [
    Tool("read_file", "Read a text file with line numbers. Relative paths resolve in the "
         "project's working folder.", _obj({"path": S, "offset": I, "limit": I}, ["path"]),
         read_file),
    Tool("write_file", "Create or overwrite a file.", _obj({"path": S, "content": S},
         ["path", "content"]), write_file),
    Tool("edit_file", "Replace exact text in a file. old_text must match exactly once "
         "unless replace_all.", _obj({"path": S, "old_text": S, "new_text": S,
                                      "replace_all": B}, ["path", "old_text", "new_text"]),
         edit_file),
    Tool("list_dir", "List a folder.", _obj({"path": S}), list_dir),
    Tool("bash", "Run a shell command in the project's working folder.",
         _obj({"command": S, "timeout": I}, ["command"]), bash),
]

MEMORY = [
    Tool("memory_list", "List memory documents with size, update time and optional preview.",
         _obj({"path_prefix": S, "include_preview": B}), memory_list),
    Tool("memory_read", "Read a memory document; returns its version token.",
         _obj({"path": _MEMORY_PATH}, ["path"]), memory_read),
    Tool("memory_write", "Create or replace a whole memory document.",
         _obj({"path": _MEMORY_PATH, "content": S, "if_version": _VERSION},
              ["path", "content", "if_version"]), memory_write),
    Tool("memory_str_replace", "Replace one exact match in a memory document.",
         _obj({"path": _MEMORY_PATH, "old_str": S, "new_str": S, "if_version": _VERSION},
              ["path", "old_str", "new_str", "if_version"]), memory_str_replace),
    Tool("memory_append", "Append text to a memory document.",
         _obj({"path": _MEMORY_PATH, "content": S, "if_version": _VERSION},
              ["path", "content", "if_version"]), memory_append),
    Tool("memory_delete", "Delete a memory document.", _obj({"path": _MEMORY_PATH}, ["path"]),
         memory_delete),
]

_LIST = Tool("list_threads", "List the project's threads, newest first.",
             _obj({"state": {"type": "string", "enum": list(THREAD_STATES)}}), list_threads)
_READ = Tool("read_thread", "Read a thread's recent user-visible messages.",
             _obj({"thread_id": S, "limit": I}, ["thread_id"]), read_thread)
_MSG_THREAD = Tool("message_thread", "Send a message to another thread. It wakes that "
                   "thread; a finished thread is reopened.",
                   _obj({"thread_id": S, "text": S, "cite_user_messages": _CITE},
                        ["thread_id", "text"]), message_thread)

COORDINATOR_TOOLS = [
    Tool("start_thread", "Start a new thread (an independent working session) for one "
         "piece of work. Give it a short title and complete instructions; attach the user's "
         "request by id.",
         _obj({"title": S, "instructions": S, "cite_user_messages": _CITE},
              ["title", "instructions"]), start_thread),
    _LIST, _READ, _MSG_THREAD,
    Tool("update_project_instructions", "Replace the project's standing instructions. Only "
         "when the user asks.", _obj({"instructions": S}, ["instructions"]),
         update_project_instructions),
]

THREAD_TOOLS = [
    Tool("message_coordinator", "Send a message to the coordinator (the project chat). "
         "Use it to ask for a separate thread or to pass on something the user said.",
         _obj({"text": S, "cite_user_messages": _CITE}, ["text"]), message_coordinator),
    _LIST, _READ, _MSG_THREAD,
    Tool("set_thread_state", "Set this thread's state. done/blocked/review_ready/failed also "
         "tell the coordinator, with your summary.",
         _obj({"state": {"type": "string", "enum": list(THREAD_STATES)}, "summary": S},
              ["state"]), set_thread_state),
    Tool("rename_thread", "Rename this thread (3-6 words, verb first).",
         _obj({"title": S}, ["title"]), rename_thread),
]


def tools_for(session: "Session") -> list[Tool]:
    role = COORDINATOR_TOOLS if session.is_coordinator else THREAD_TOOLS
    return WORKSPACE + MEMORY + role


def run_tool(tools: list[Tool], ctx: ToolContext, name: str, raw_args: str) -> str:
    tool = next((t for t in tools if t.name == name), None)
    if tool is None:
        return f"error: unknown tool {name}"
    try:
        args: dict[str, Any] = json.loads(raw_args or "{}")
    except json.JSONDecodeError as e:
        return f"error: arguments are not valid JSON: {e}"
    try:
        return tool.handler(ctx, **args)
    except TypeError as e:
        return f"error: bad arguments: {e}"
    except Exception as e:  # tools must never crash the loop
        return f"error: {type(e).__name__}: {e}"
