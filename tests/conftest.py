import json
from collections import deque

import pytest

from dsproj.llm import Completion
from dsproj.store import Project


class ScriptedLLM:
    """Returns scripted responses per session; records every request."""

    def __init__(self, script):
        # script: callable(messages, tools) -> dict message, or list of dicts
        self.script = script
        self.calls = []
        self._queue = deque(script) if isinstance(script, list) else None

    def complete(self, messages, tools=None):
        self.calls.append((messages, tools))
        msg = self._queue.popleft() if self._queue is not None else self.script(messages, tools)
        msg = {"role": "assistant", "content": "", **msg}
        return Completion(msg, {"total_tokens": 1})


def call(name, cid="c1", **args):
    return {"id": cid, "type": "function",
            "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}


@pytest.fixture
def project(tmp_path):
    return Project.create("Demo", instructions="Reply in Chinese.", root=tmp_path / "projects")
