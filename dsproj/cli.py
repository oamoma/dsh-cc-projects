"""Command line: ``dsproj``."""
from __future__ import annotations

import argparse
import json
import sys
import textwrap

from .llm import DeepSeekClient
from .runtime import Runtime
from .store import THREAD_STATES, Project, Session, StoreError

DIM, BOLD, CYAN, GREEN, YELLOW, RESET = "\033[2m", "\033[1m", "\033[36m", "\033[32m", "\033[33m", "\033[0m"
if not sys.stdout.isatty():
    DIM = BOLD = CYAN = GREEN = YELLOW = RESET = ""


def _label(s: Session) -> str:
    return "project chat" if s.is_coordinator else f"{s.title} ({s.id})"


def _make_runtime(project: Project, args) -> Runtime:
    llm = DeepSeekClient(model=args.model or "deepseek-v4-pro", thinking=not args.no_thinking,
                         reasoning_effort=args.effort)
    rt = Runtime(project, llm, max_workers=args.workers)
    verbose = args.verbose

    def show(kind: str, s: Session, data: dict) -> None:
        tag = f"{DIM}[{_label(s)}]{RESET}"
        if kind == "reply":
            print(f"\n{BOLD}{CYAN}● {_label(s)}{RESET}\n{data['text']}\n")
        elif kind == "thread_started":
            print(f"{GREEN}+ thread started:{RESET} {data['title']} ({s.id})")
        elif kind == "tool_call" and verbose:
            print(f"{tag} {YELLOW}{data['name']}{RESET} {DIM}{(data['arguments'] or '')[:200]}{RESET}")
        elif kind == "tool_call":
            print(f"{tag} {DIM}{data['name']}{RESET}")
        elif kind == "error":
            print(f"{tag} {YELLOW}{data['text']}{RESET}")
        elif kind == "compacted":
            print(f"{tag} {DIM}context compacted ({data['removed']} messages summarized){RESET}")

    rt.on(show)
    return rt


def cmd_new(args) -> None:
    instr = args.instructions or ""
    if args.instructions_file:
        instr = open(args.instructions_file, encoding="utf-8").read()
    p = Project.create(args.name, instructions=instr, workdir=args.workdir)
    print(f"created project {p.slug} at {p.dir}")


def cmd_ls(args) -> None:
    for p in Project.list_all():
        threads = p.threads()
        active = sum(1 for t in threads if t.state in ("working", "blocked", "review_ready"))
        print(f"{p.slug:30} {len(threads):3} threads, {active} open   {p.name}")


def cmd_threads(args) -> None:
    p = Project.open(args.project)
    for t in p.threads(args.state):
        m = t.meta()
        print(f"{t.id}  {m.get('state', ''):12} {m.get('updated', '')}  {m.get('title')}")


def cmd_show(args) -> None:
    p = Project.open(args.project)
    s = p.get_thread(args.thread) if args.thread else p.coordinator
    for m in s.transcript()[-args.limit:]:
        who = m.get("name") or m["author"]
        print(f"{DIM}{m['ts']} {m['id']}{RESET} {BOLD}{who}{RESET}\n{m['text']}\n")


def cmd_say(args) -> None:
    p = Project.open(args.project)
    s = p.get_thread(args.thread) if args.thread else p.coordinator
    rt = _make_runtime(p, args)
    rt.send_user_message(s, args.text)
    rt.run_until_idle()


def cmd_run(args) -> None:
    p = Project.open(args.project)
    rt = _make_runtime(p, args)
    res = rt.run_until_idle()
    if not res:
        print("nothing pending")


def cmd_state(args) -> None:
    p = Project.open(args.project)
    t = p.get_thread(args.thread)
    t.update_meta(state=args.state)
    print(f"{t.id} -> {args.state}")


def cmd_memory(args) -> None:
    p = Project.open(args.project)
    if args.path:
        print(p.memory.read(args.path)["content"])
    else:
        for d in p.memory.list(preview=True):
            print(f"{d['path']:40} {d['size']:6}  {d.get('preview', '')}")


def cmd_instructions(args) -> None:
    p = Project.open(args.project)
    if args.set is not None:
        p.update_config(instructions=args.set)
        print("instructions updated")
    else:
        print(p.config.get("instructions") or "(none)")


HELP = textwrap.dedent("""\
    /threads            list threads
    /open <thread-id>   talk to a thread directly
    /back               back to the project chat
    /memory [path]      list or read project memory
    /instructions       show project instructions
    /quit               leave
""")


def cmd_chat(args) -> None:
    p = Project.open(args.project)
    rt = _make_runtime(p, args)
    cur = p.coordinator
    print(f"{BOLD}{p.name}{RESET}  {DIM}(/help for commands){RESET}")
    if rt.pending_sessions():
        rt.run_until_idle()
    while True:
        try:
            line = input(f"{BOLD}{'chat' if cur.is_coordinator else cur.id}> {RESET}").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return
        if not line:
            continue
        if line.startswith("/"):
            cmd, _, rest = line.partition(" ")
            try:
                if cmd in ("/quit", "/exit"):
                    return
                elif cmd == "/help":
                    print(HELP)
                elif cmd == "/threads":
                    for t in p.threads():
                        print(f"  {t.id}  {t.state:12} {t.title}")
                elif cmd == "/open":
                    cur = p.get_thread(rest.strip())
                    for m in cur.transcript()[-6:]:
                        print(f"{DIM}{m.get('name') or m['author']}:{RESET} {m['text']}\n")
                elif cmd == "/back":
                    cur = p.coordinator
                elif cmd == "/memory":
                    if rest.strip():
                        print(p.memory.read(rest.strip())["content"])
                    else:
                        print(json.dumps(p.memory.list(preview=True), ensure_ascii=False, indent=1))
                elif cmd == "/instructions":
                    print(p.config.get("instructions") or "(none)")
                else:
                    print(HELP)
            except StoreError as e:
                print(f"error: {e}")
            continue
        rt.send_user_message(cur, line)
        rt.run_until_idle()


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="dsproj", description="Claude Code style projects on DeepSeek")
    ap.add_argument("--model", help="DeepSeek model (default deepseek-v4-pro or $DSPROJ_MODEL)")
    ap.add_argument("--no-thinking", action="store_true", help="disable thinking mode")
    ap.add_argument("--effort", help="reasoning_effort, e.g. high")
    ap.add_argument("--workers", type=int, default=4, help="threads that may run at once")
    ap.add_argument("-v", "--verbose", action="store_true")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("new", help="create a project")
    s.add_argument("name")
    s.add_argument("--instructions")
    s.add_argument("--instructions-file")
    s.add_argument("--workdir", help="folder the agents work in (default: the shared files folder)")
    s.set_defaults(fn=cmd_new)

    sub.add_parser("ls", help="list projects").set_defaults(fn=cmd_ls)

    s = sub.add_parser("chat", help="interactive project chat")
    s.add_argument("project")
    s.set_defaults(fn=cmd_chat)

    s = sub.add_parser("say", help="send one message and run until idle")
    s.add_argument("project")
    s.add_argument("text")
    s.add_argument("--thread")
    s.set_defaults(fn=cmd_say)

    s = sub.add_parser("run", help="process pending events")
    s.add_argument("project")
    s.set_defaults(fn=cmd_run)

    s = sub.add_parser("threads", help="list threads")
    s.add_argument("project")
    s.add_argument("--state", choices=THREAD_STATES)
    s.set_defaults(fn=cmd_threads)

    s = sub.add_parser("show", help="show a transcript")
    s.add_argument("project")
    s.add_argument("--thread")
    s.add_argument("--limit", type=int, default=20)
    s.set_defaults(fn=cmd_show)

    s = sub.add_parser("state", help="set a thread's state")
    s.add_argument("project")
    s.add_argument("thread")
    s.add_argument("state", choices=THREAD_STATES)
    s.set_defaults(fn=cmd_state)

    s = sub.add_parser("memory", help="list or read project memory")
    s.add_argument("project")
    s.add_argument("path", nargs="?")
    s.set_defaults(fn=cmd_memory)

    s = sub.add_parser("instructions", help="show or set project instructions")
    s.add_argument("project")
    s.add_argument("--set")
    s.set_defaults(fn=cmd_instructions)

    args = ap.parse_args(argv)
    try:
        args.fn(args)
    except StoreError as e:
        sys.exit(f"error: {e}")


if __name__ == "__main__":
    main()
