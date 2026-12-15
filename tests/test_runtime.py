import json

from conftest import ScriptedLLM, call

from dsproj.runtime import Runtime


def _role(messages):
    sys = messages[0]["content"]
    return "coordinator" if "Your role: coordinator" in sys else "thread"


def test_coordinator_starts_thread_which_reports_back(project):
    """Full loop: user -> coordinator -> start_thread -> thread works, saves memory,
    writes a shared file, sets done -> coordinator is woken and summarizes."""
    state = {"coord": 0, "thread": 0}

    def script(messages, tools):
        names = {t["function"]["name"] for t in tools}
        if _role(messages) == "coordinator":
            assert "start_thread" in names and "set_thread_state" not in names
            state["coord"] += 1
            n = state["coord"]
            if n == 1:
                wake = messages[-1]["content"]
                assert 'kind="user"' in wake and "<project-memory-index>" in wake
                mid = wake.split('id="')[1].split('"')[0]
                user_msg_id = project.coordinator.transcript()[0]["id"]
                return {"content": "", "tool_calls": [call(
                    "start_thread", title="Write hello file",
                    instructions="Write hello.txt in shared files", cite_user_messages=[user_msg_id])],
                    "reasoning_content": "delegate"}
            if n == 2:
                return {"content": "已开线程处理。"}
            # woken by thread_update
            wake = messages[-1]["content"]
            assert 'kind="thread_update"' in wake and 'state="done"' in wake
            return {"content": "线程已完成：hello.txt 已写好。"}
        # thread
        assert "start_thread" not in names and "set_thread_state" in names
        state["thread"] += 1
        n = state["thread"]
        if n == 1:
            wake = messages[-1]["content"]
            assert 'kind="spawn"' in wake and '<cited author="user"' in wake
            assert "Reply in Chinese." in messages[0]["content"]
            return {"tool_calls": [
                call("write_file", "a", path=str(project.files_dir / "hello.txt"), content="hi"),
                call("memory_write", "b", path="/topics/hello.md",
                     content="---\nname: hello\ndescription: hello facts\n---\nhi", if_version="new"),
            ]}
        if n == 2:
            # every earlier assistant message is resent with its reasoning_content intact
            return {"tool_calls": [call("set_thread_state", state="done", summary="wrote hello.txt")]}
        return {"content": "完成。"}

    llm = ScriptedLLM(script)
    rt = Runtime(project, llm)
    rt.send_user_message(project.coordinator, "写一个 hello 文件")
    rt.run_until_idle()

    assert (project.files_dir / "hello.txt").read_text() == "hi"
    assert project.memory.read("/topics/hello.md")["content"].endswith("hi")
    [t] = project.threads()
    assert t.title == "Write hello file" and t.state == "done"
    assert [m["text"] for m in t.transcript()] == ["完成。"]
    coord_replies = [m["text"] for m in project.coordinator.transcript() if m["author"] == "assistant"]
    assert coord_replies == ["已开线程处理。", "线程已完成：hello.txt 已写好。"]
    # reasoning_content was kept in history for resending
    hist = project.coordinator.history()
    assert any(m.get("reasoning_content") == "delegate" for m in hist)


def test_history_resent_with_reasoning(project):
    llm = ScriptedLLM([
        {"reasoning_content": "think-1", "tool_calls": [call("list_dir", path=".")]},
        {"reasoning_content": "think-2", "content": "ok"},
    ])
    rt = Runtime(project, llm)
    rt.send_user_message(project.coordinator, "hi")
    rt.run_until_idle()
    second_request = llm.calls[1][0]
    assistants = [m for m in second_request if m["role"] == "assistant"]
    assert assistants[0]["reasoning_content"] == "think-1"
    tool_msgs = [m for m in second_request if m["role"] == "tool"]
    assert tool_msgs[0]["tool_call_id"] == "c1"


def test_user_can_message_thread_directly_and_reopen(project):
    t = project.create_thread("Thing")
    t.update_meta(state="done")
    llm = ScriptedLLM([{"content": "sure"}])
    rt = Runtime(project, llm)
    rt.send_user_message(t, "one more change")
    assert t.state == "working"
    rt.run_until_idle()
    assert t.transcript()[-1]["text"] == "sure"
    # the model answered without setting a state: the thread goes back to done
    assert t.state == "done"


def test_reopened_thread_keeps_state_the_model_set(project):
    t = project.create_thread("Thing")
    t.update_meta(state="done")
    llm = ScriptedLLM([{"tool_calls": [call("set_thread_state", state="blocked", summary="need input")]},
                       {"content": "which one?"}])
    rt = Runtime(project, llm)
    rt.send_user_message(t, "one more change")
    rt.run_turn(t)
    assert t.state == "blocked"


def test_client_sends_no_auth_header_without_key(monkeypatch):
    import io
    import json as _json
    import urllib.request
    from dsproj.llm import DeepSeekClient

    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["headers"] = dict(req.header_items())
        body = {"choices": [{"message": {"role": "assistant", "content": "hi"}, "finish_reason": "stop"}]}
        return io.BytesIO(_json.dumps(body).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    comp = DeepSeekClient().complete([{"role": "user", "content": "hi"}])
    assert comp.content == "hi" and "Authorization" not in seen["headers"]


def test_thread_to_thread_message(project):
    a = project.create_thread("A")
    b = project.create_thread("B")
    seq = {a.id: [{"tool_calls": [call("message_thread", thread_id=b.id, text="api ready")]},
                  {"content": "told B"}],
           b.id: [{"content": "got it"}]}

    def script(messages, tools):
        sys = messages[0]["content"]
        sid = a.id if f"({a.id})" in sys else b.id
        return seq[sid].pop(0)

    rt = Runtime(project, ScriptedLLM(script))
    a.deliver("relay", "go", sender="coordinator")
    rt.run_until_idle()
    assert b.transcript()[-1]["text"] == "got it"
    assert 'from="' + a.id in b.history()[0]["content"]


def test_bad_tool_calls_do_not_crash(project):
    llm = ScriptedLLM([
        {"tool_calls": [call("nope", "x"),
                        {"id": "y", "type": "function", "function": {"name": "read_file", "arguments": "{bad"}},
                        call("read_file", "z", wrong=1)]},
        {"content": "done"},
    ])
    rt = Runtime(project, llm)
    rt.send_user_message(project.coordinator, "hi")
    rt.run_until_idle()
    outs = [m["content"] for m in project.coordinator.history() if m["role"] == "tool"]
    assert outs[0].startswith("error: unknown tool")
    assert "not valid JSON" in outs[1]
    assert outs[2].startswith("error: bad arguments")


def test_compaction_keeps_tool_pairs(project):
    rt = Runtime(project, None, compact_at_chars=500, keep_recent=2)
    s = project.coordinator
    hist = []
    for i in range(6):
        hist += [{"role": "user", "content": f"u{i} " + "x" * 100},
                 {"role": "assistant", "content": "", "tool_calls": [call("list_dir", f"c{i}")]},
                 {"role": "tool", "tool_call_id": f"c{i}", "content": "y" * 50},
                 {"role": "assistant", "content": f"a{i}"}]
    rt.llm = ScriptedLLM([{"content": "SUMMARY"}])
    new = rt._maybe_compact(s, hist)
    assert "SUMMARY" in new[0]["content"]
    assert new[1]["role"] == "user"
    ids = {c["id"] for m in new for c in m.get("tool_calls") or []}
    assert {m["tool_call_id"] for m in new if m["role"] == "tool"} <= ids
    assert len(s.history()) == len(new)


def test_cli_smoke(tmp_path, monkeypatch, capsys):
    from dsproj import cli
    monkeypatch.setenv("DSPROJ_HOME", str(tmp_path))
    cli.main(["new", "My Proj", "--instructions", "be brief"])
    cli.main(["ls"])
    cli.main(["instructions", "my-proj"])
    cli.main(["memory", "my-proj"])
    out = capsys.readouterr().out
    assert "created project my-proj" in out and "be brief" in out and "/MEMORY.md" in out


def test_llm_error_is_reported_not_raised(project):
    class Boom:
        def complete(self, *a, **k):
            raise RuntimeError("api down")

    t = project.create_thread("T")
    t.deliver("relay", "go", sender="coordinator")
    rt = Runtime(project, Boom())
    rt.send_user_message(project.coordinator, "hi")
    res = rt.run_until_idle()
    assert len(res) == 2
    assert t.state == "failed"
    assert "api down" in project.coordinator.transcript()[-1]["text"]
