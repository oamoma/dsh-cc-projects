"""The agent loop and the dispatcher that wakes sessions.

A session runs one *turn* per wake: it takes its pending inbox events, adds them to its
history as one user message, then loops model -> tools -> model until the model answers
without tool calls. The answer goes to the session's transcript (what the person sees).

The dispatcher runs every session that has pending events, several at once, until the
project is idle. Threads therefore work in parallel, and messages between sessions
(coordinator <-> thread, thread <-> thread) are just inbox events.
"""
from __future__ import annotations

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Callable

from . import prompts
from .llm import LLM, Completion
from .store import Project, Session
from .tools import ToolContext, run_tool, tools_for

Listener = Callable[[str, Session, dict], None]


@dataclass
class TurnResult:
    session_id: str
    reply: str
    steps: int
    usage: dict = field(default_factory=dict)


class Runtime:
    def __init__(self, project: Project, llm: LLM, max_workers: int = 4, max_steps: int = 60,
                 compact_at_chars: int = 400_000, keep_recent: int = 12):
        self.project = project
        self.llm = llm
        self.max_workers = max_workers
        self.max_steps = max_steps
        self.compact_at_chars = compact_at_chars
        self.keep_recent = keep_recent
        self.listeners: list[Listener] = []
        self._running: set[str] = set()
        self._guard = threading.Lock()

    # events for UIs ---------------------------------------------------------
    def on(self, fn: Listener) -> None:
        self.listeners.append(fn)

    def _emit(self, kind: str, session: Session, data: dict) -> None:
        for fn in self.listeners:
            try:
                fn(kind, session, data)
            except Exception:
                pass

    def notify_started(self, thread: Session) -> None:
        self._emit("thread_started", thread, {"title": thread.title})

    # person -> session ---------------------------------------------------------
    def send_user_message(self, session: Session, text: str, author: str = "user") -> dict:
        entry = session.post("user", text, name=author)
        session.deliver("user", text, sender=author, message_id=entry["id"])
        session.reopen()
        return entry

    # dispatcher ------------------------------------------------------------------
    def pending_sessions(self) -> list[Session]:
        out = []
        coord = self.project.coordinator
        if coord.has_pending():
            out.append(coord)
        for t in self.project.threads():
            if t.state != "stopped" and t.has_pending():
                out.append(t)
        return out

    def run_until_idle(self, max_rounds: int = 50) -> list[TurnResult]:
        results: list[TurnResult] = []
        with ThreadPoolExecutor(self.max_workers) as pool:
            for _ in range(max_rounds):
                ready = [s for s in self.pending_sessions() if s.id not in self._running]
                if not ready:
                    break
                futures = [pool.submit(self.run_turn, s) for s in ready]
                for f in futures:
                    r = f.result()
                    if r:
                        results.append(r)
        return results

    # one turn --------------------------------------------------------------------
    def run_turn(self, session: Session) -> TurnResult | None:
        with self._guard:
            if session.id in self._running:
                return None
            self._running.add(session.id)
        try:
            return self._turn(session)
        except Exception as e:  # one failing session must not stop the others
            msg = f"(turn failed: {type(e).__name__}: {e})"
            session.post("system", msg)
            if not session.is_coordinator:
                session.update_meta(state="failed")
            self._emit("error", session, {"text": msg})
            return TurnResult(session.id, msg, 0)
        finally:
            with self._guard:
                self._running.discard(session.id)

    def _turn(self, session: Session) -> TurnResult | None:
        events = session.take_pending()
        if not events:
            return None
        history = session.history()
        first = not history
        wake = {"role": "user", "content": prompts.format_wake(self.project, session, events, first)}
        session.add_history(wake)
        history.append(wake)
        self._emit("turn_start", session, {"events": events})

        tools = tools_for(session)
        schemas = [t.schema() for t in tools]
        ctx = ToolContext(self.project, session, self)
        usage: dict = {}
        reply = ""
        steps = 0
        for steps in range(1, self.max_steps + 1):
            history = self._maybe_compact(session, history)
            messages = [{"role": "system", "content": prompts.system_prompt(self.project, session)}]
            messages += history
            comp: Completion = self.llm.complete(messages, schemas)
            _add_usage(usage, comp.usage)
            session.add_history(comp.message)
            history.append(comp.message)
            if not comp.tool_calls:
                reply = comp.content
                break
            for call in comp.tool_calls:
                fn = call["function"]
                self._emit("tool_call", session, {"name": fn["name"], "arguments": fn.get("arguments")})
                out = run_tool(tools, ctx, fn["name"], fn.get("arguments") or "{}")
                self._emit("tool_result", session, {"name": fn["name"], "output": out})
                tmsg = {"role": "tool", "tool_call_id": call["id"], "content": out}
                session.add_history(tmsg)
                history.append(tmsg)
        else:
            reply = f"(stopped after {self.max_steps} steps without a final answer)"
            session.update_meta(state="blocked")

        # Models often answer a follow-up without setting the state again. A thread that
        # had finished goes back to that state, so that it does not look busy forever.
        meta = session.meta()
        if (not session.is_coordinator and not ctx.state_set and meta.get("state") == "working"
                and meta.get("settled") and not session.has_pending()):
            session.update_meta(state=meta["settled"])
        if reply.strip():
            entry = session.post("assistant", reply)
            self._emit("reply", session, entry)
        session.update_meta(turns=session.meta().get("turns", 0) + 1)
        return TurnResult(session.id, reply, steps, usage)

    # context compaction ------------------------------------------------------------
    def _maybe_compact(self, session: Session, history: list[dict]) -> list[dict]:
        size = sum(len(json.dumps(m, ensure_ascii=False)) for m in history)
        if size < self.compact_at_chars:
            return history
        # Cut at a user message so tool calls and their results stay together.
        cut = None
        user_idx = [i for i, m in enumerate(history) if m["role"] == "user"]
        for i in reversed(user_idx):
            if len(history) - i >= self.keep_recent:
                cut = i
                break
        if not cut:
            return history
        old, recent = history[:cut], history[cut:]
        transcript = "\n\n".join(_render(m) for m in old)
        comp = self.llm.complete([
            {"role": "system", "content": prompts.SUMMARIZE},
            {"role": "user", "content": transcript},
        ])
        summary = {"role": "user", "content": "<session-summary>\n" + comp.content +
                   "\n</session-summary>"}
        new = [summary] + recent
        # rewrite history file
        from .store import atomic_write
        atomic_write(session.dir / "history.jsonl",
                     "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in new))
        self._emit("compacted", session, {"removed": len(old)})
        return new


def _render(m: dict) -> str:
    if m["role"] == "tool":
        return f"[tool result]\n{m['content'][:4000]}"
    text = m.get("content") or ""
    for c in m.get("tool_calls") or []:
        text += f"\n[tool call {c['function']['name']}] {c['function'].get('arguments', '')[:2000]}"
    return f"[{m['role']}]\n{text}"


def _add_usage(acc: dict, u: dict) -> None:
    for k, v in (u or {}).items():
        if isinstance(v, (int, float)):
            acc[k] = acc.get(k, 0) + v
