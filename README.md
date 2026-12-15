# dsproj：在 DeepSeek harness 中实现 Claude Code 的 projects

> **dsh 插件版在 [`dsh-projects/`](dsh-projects/README.md)**：把 projects 做成了 DeepSeek Harness（`dsh`）的插件，带 Web 界面。下面是早先的独立命令行版 `dsproj`。

`dsproj` 是一个基于 DeepSeek API 的智能体 harness，实现了 Claude Code projects 的核心机制：

| 概念 | 说明 |
| --- | --- |
| 项目（project） | 名称、常驻指令（相当于项目级 CLAUDE.md）、工作目录 |
| 协调者（coordinator） | 项目主对话。快问快答自己回答，真正的工作交给线程 |
| 线程（thread） | 每项任务一个独立会话，各自有历史、对用户可见的消息、状态；多个线程可并行 |
| 线程状态 | `working` / `blocked` / `review_ready` / `done` / `failed` / `stopped` |
| 会话间消息 | 协调者 ↔ 线程、线程 ↔ 线程，都是投递到对方收件箱（inbox）的事件，会唤醒对方 |
| 项目记忆 | 所有会话共享的 markdown 文档 + `MEMORY.md` 索引，带版本号做乐观并发控制 |
| 共享文件 | 项目级 `files/` 目录，比线程活得久，所有线程可读写 |
| 引用用户原话 | 转交任务时可按 id 附上用户原始消息（`<cited author="user">`），区分"用户说的"和"另一个智能体说的" |

无第三方运行时依赖（只用 Python 标准库），Python ≥ 3.10。

## 快速开始

```bash
pip install -e .
export DEEPSEEK_API_KEY=sk-...   # 如果出站代理或网关会替你加上鉴权，可以不设

dsproj new "我的应用" --workdir ~/code/my-app --instructions "用中文回复；提交前跑测试"
dsproj chat 我的应用        # 进入项目主对话（交互式）
```

交互命令：`/threads` 列线程，`/open <线程id>` 直接和某线程对话，`/back` 回到主对话，`/memory [路径]` 查看记忆，`/instructions` 查看常驻指令。

非交互用法：

```bash
dsproj say 我的应用 "修复登录页在 Safari 上的 bug"      # 发给协调者，跑到所有会话空闲
dsproj say 我的应用 --thread thr_xxx "顺便加个测试"      # 直接发给某线程
dsproj threads 我的应用 --state blocked
dsproj show 我的应用 --thread thr_xxx
dsproj memory 我的应用 /MEMORY.md
dsproj state 我的应用 thr_xxx stopped
```

全局选项：`--model`（默认 `deepseek-v4-pro`，或环境变量 `DSPROJ_MODEL`）、`--no-thinking`、`--effort high`、`--workers 4`（最多几个会话并行）、`-v`。
数据目录默认 `~/.dsproj`，可用 `DSPROJ_HOME` 修改；API 地址可用 `DEEPSEEK_BASE_URL` 修改。

## 架构

```
dsproj/
  llm.py      DeepSeek Chat Completions 客户端（OpenAI 兼容，标准库实现）
  store.py    磁盘存储：项目、会话（meta/history/transcript/inbox）、记忆、文件锁
  tools.py    模型可调用的工具：工作区、记忆、协调者工具、线程工具
  prompts.py  系统提示词与 wake 格式
  runtime.py  智能体循环 + 调度器（并行唤醒有待处理事件的会话）+ 上下文压缩
  cli.py      命令行
```

磁盘布局：

```
~/.dsproj/projects/<slug>/
  project.json                名称、常驻指令、工作目录
  memory/MEMORY.md  memory/…  项目记忆
  files/                      共享文件
  sessions/coordinator/       项目主对话
  sessions/<thread-id>/
    meta.json                 标题、状态、收件箱游标
    history.jsonl             发给模型的完整历史（含 reasoning_content）
    transcript.jsonl          用户可见的消息
    inbox.jsonl               待唤醒事件
```

### 一轮（turn）怎么跑

1. 用户消息或其他会话的消息作为事件写入目标会话的 `inbox.jsonl`。
2. 调度器找出所有有待处理事件的会话，用线程池并行执行（同一会话不会并发）。
3. 每个会话把新事件格式化成一条 `<wake>` 用户消息；首次唤醒时附上 `MEMORY.md` 索引。
4. 模型 → 工具 → 模型 循环，直到模型不再调用工具；最终文本写入 transcript，即用户看到的回复。
5. 线程调用 `set_thread_state(done|blocked|review_ready|failed, summary)` 时会给协调者投递 `thread_update` 事件，协调者被唤醒后向用户汇报。
6. 调度器循环直到整个项目空闲。

### DeepSeek 相关细节

- 思考模式默认开启。按 [DeepSeek 文档](https://api-docs.deepseek.com/guides/thinking_mode)，请求带 `tools` 时必须回传之前所有轮次的 `reasoning_content`，否则返回 400。所以 `history.jsonl` 原样保存模型返回的 assistant 消息（content + reasoning_content + tool_calls）并原样重发。
- 系统提示词每个会话固定（记忆索引放在首次 wake 里而不是系统提示词里），以便命中 DeepSeek 的前缀缓存。
- 没有设置 `DEEPSEEK_API_KEY` 时不带 `Authorization` 头直接请求，适用于由出站代理注入凭据的环境；如果没有任何一层加上凭据，API 返回的 401 会原样报出来。
- 模型回答线程里的追问时经常不再调用 `set_thread_state`。已完成（`done` / `review_ready`）的线程被追问后如果模型没有重新设状态，会自动回到原来的完成状态，不会一直显示 `working`。
- 历史超过阈值时压缩：在某条用户消息处切开（保证 tool_call 和 tool 结果不被拆散），旧的部分由模型总结成 `<session-summary>`。

### 安全说明

工具包括 `bash` 和任意路径的文件读写，没有沙箱或权限确认，请只在你信任的目录下运行。记忆路径被限制在 `memory/` 目录内。

## 测试

```bash
pip install -e '.[dev]'
pytest
```

已用真实 DeepSeek API（`deepseek-v4-pro` 和 `deepseek-flash`）跑通过完整流程。自动化测试用脚本化的假 LLM 覆盖完整流程（用户 → 协调者开线程 → 线程写文件和记忆并完成 → 协调者汇报）、reasoning_content 回传、线程间消息、错误工具调用、上下文压缩等，不需要 API key。

## 尚未实现 / 后续方向

- 权限模式（工具调用前让用户确认）
- 定时唤醒、PR 订阅等外部事件源
- Web UI（目前只有 CLI；`Runtime.on()` 事件钩子可接任意前端）
- 流式输出
