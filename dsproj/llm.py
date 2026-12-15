"""DeepSeek Chat Completions client (OpenAI-compatible), stdlib only.

Thinking mode note: when a request carries ``tools``, DeepSeek requires the
``reasoning_content`` of every earlier assistant turn to be sent back, or it
answers 400. We therefore keep assistant messages exactly as returned
(content + reasoning_content + tool_calls) and resend them unchanged.
"""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Protocol

DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-v4-pro"


class LLMError(RuntimeError):
    pass


@dataclass
class Completion:
    message: dict[str, Any]  # assistant message, ready to append to history
    usage: dict[str, Any] = field(default_factory=dict)
    finish_reason: str | None = None

    @property
    def tool_calls(self) -> list[dict[str, Any]]:
        return self.message.get("tool_calls") or []

    @property
    def content(self) -> str:
        return self.message.get("content") or ""


class LLM(Protocol):
    def complete(self, messages: list[dict], tools: list[dict] | None = None) -> Completion: ...


@dataclass
class DeepSeekClient:
    api_key: str | None = None
    model: str = DEFAULT_MODEL
    base_url: str = DEFAULT_BASE_URL
    thinking: bool = True
    reasoning_effort: str | None = None  # e.g. "high"; None = server default
    max_tokens: int | None = None
    timeout: float = 600.0
    max_retries: int = 3

    def __post_init__(self) -> None:
        self.api_key = self.api_key or os.environ.get("DEEPSEEK_API_KEY")
        self.model = os.environ.get("DSPROJ_MODEL", self.model)
        self.base_url = os.environ.get("DEEPSEEK_BASE_URL", self.base_url).rstrip("/")

    def complete(self, messages: list[dict], tools: list[dict] | None = None) -> Completion:
        body: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "thinking": {"type": "enabled" if self.thinking else "disabled"},
        }
        if self.reasoning_effort:
            body["reasoning_effort"] = self.reasoning_effort
        if self.max_tokens:
            body["max_tokens"] = self.max_tokens
        if tools:
            body["tools"] = tools
        data = self._post("/chat/completions", body)
        choice = data["choices"][0]
        msg = choice["message"]
        out: dict[str, Any] = {"role": "assistant", "content": msg.get("content") or ""}
        if msg.get("reasoning_content"):
            out["reasoning_content"] = msg["reasoning_content"]
        if msg.get("tool_calls"):
            out["tool_calls"] = msg["tool_calls"]
        return Completion(out, data.get("usage") or {}, choice.get("finish_reason"))

    def _post(self, path: str, body: dict) -> dict:
        # No key is fine when something on the way (an egress proxy, a gateway) adds the
        # credential; if nothing does, the API answers 401 and we explain it below.
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(
            self.base_url + path, data=json.dumps(body).encode(), headers=headers, method="POST"
        )
        delay = 2.0
        for attempt in range(self.max_retries + 1):
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return json.loads(resp.read())
            except urllib.error.HTTPError as e:
                detail = e.read().decode(errors="replace")
                if e.code in (429, 500, 502, 503) and attempt < self.max_retries:
                    time.sleep(delay)
                    delay *= 2
                    continue
                hint = ""
                if e.code == 401 and not self.api_key:
                    hint = " (DEEPSEEK_API_KEY is not set and no proxy added a credential)"
                raise LLMError(f"DeepSeek API {e.code}: {detail}{hint}") from e
            except urllib.error.URLError as e:
                if attempt < self.max_retries:
                    time.sleep(delay)
                    delay *= 2
                    continue
                raise LLMError(f"DeepSeek API unreachable: {e}") from e
        raise LLMError("unreachable")
