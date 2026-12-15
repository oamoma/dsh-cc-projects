# dsh-projects

把 Claude Code 的 projects 做进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的插件，带 Web 界面。

一个项目有名称、常驻指令和工作目录。你在**项目对话**里和**协调者**说话，协调者把每件事交给一个**线程**去做；线程是独立的 dsh 会话，做完后汇报状态。项目里的所有会话共用一份**记忆**和一个**共享文件夹**。

![线程页：协调者开出的三个线程，一个待查看，两个进行中](docs/images/threads-working.png)

## 安装

需要 dsh 0.3.x（Node 24）。

```sh
dsh plugin --profile web add "github:oamoma/dsh-cc-projects"
dsh web
```

仓库里已经带着构建好的 `lib/`，安装时不需要再构建。也可以先克隆，再在仓库目录里执行 `dsh plugin --profile web add .`。

打开 Web 界面后，左侧栏会多出**项目**一项。

## 使用

### 1. 新建项目

点左侧栏的“项目”，再点“新建项目”。填名称；工作目录填本机已有的文件夹，留空会自动建一个；项目指令是每个会话都会收到的常驻要求。

![新建项目表单](docs/images/new-project.png)

### 2. 把事情交给协调者

在“线程”页上方的输入框里写要做的事，点“发给协调者”。协调者会把每件事拆给一个线程，各线程同时开工。想跳过协调者，勾选“直接开线程”，填标题和任务说明即可。

线程卡片会显示状态、进度清单、最新汇报和交付的文件。上面第一张图就是三件事交出去几分钟后的样子。

### 3. 在项目对话里看结果

点右上角“打开项目对话”，进入协调者的会话。这是原生的 dsh 对话，线程汇报后协调者会在这里总结结果。项目的所有会话也都列在左侧栏这个项目的工作区下面。

![项目对话：协调者汇总三个线程的结果](docs/images/chat.png)

### 4. 处理线程

线程按“需要你处理 / 进行中 / 已设提醒 / 已完成 / 已解决”分组。每张卡片上可以：

- **打开会话**：进入这个线程的原生 dsh 对话，看完整过程或处理审批。
- **回复**：给线程补充要求或回答它的问题，它会继续干并重新汇报。
- **停止 / 继续**：运行中的线程可以停止；停了却没汇报的线程（比如 dsh 重启过）显示“已停止”，点“继续”让它从已有进度接着做。
- **重命名**：改线程标题，会话标题同步修改。
- **稍后提醒**：先放一边，1、3 或 7 天后回到“需要你处理”。
- **标记为已解决**：收起这个线程；以后再给它发消息会自动重新打开。
- 点文件名下载线程交付的文件。

已解决的线程折叠成一行，点标题前的箭头展开。汇报很长时只显示前几行，点一下展开全文。

![线程分组：一个待查看，一个已设提醒](docs/images/threads-groups.png)

线程的状态含义：

| 状态 | 含义 |
|---|---|
| 进行中 | 线程正在干活 |
| 待查看 | 已交付，等你看 |
| 等待你 | 线程卡住了，需要你回答 |
| 等待审批 / 等待回答 | 会话里有一个待处理的审批或提问，点“打开会话”处理 |
| 已完成 | 没有剩下的事 |
| 失败 | 线程没能做成 |
| 已停止 | 会话停了但没有汇报，点“继续”或回复它可以让它接着做 |

### 5. 共享记忆

“记忆”页是项目里所有会话共用的记忆：一组 markdown 文档，`MEMORY.md` 是索引，会注入每个会话的上下文。协调者和线程会自己往里记约定和决定，你也可以在这里新建、编辑、删除。

![记忆页](docs/images/memory.png)

### 6. 共享文件

“文件”页是项目的共享文件夹。线程交付的文件会出现在这里，你也可以上传文件给线程用。

![文件页](docs/images/files.png)

### 7. 指令与设置

“指令与设置”页可以改项目名称和项目指令，改完对之后的每一轮对话生效。页面底部可以删除项目：会删掉它的记忆和共享文件，会话和工作目录保留。

![指令与设置页](docs/images/settings.png)

## 和 Claude Code projects 的对应

| Claude Code projects | 本插件 |
|---|---|
| 项目：名称、指令、仓库 | 项目：名称、常驻指令、工作目录（同时登记为 dsh 工作区） |
| 项目对话里的协调者 | 协调者会话，工具 `project_thread_start`、`project_thread_message`、`project_thread_list`、`project_thread_read`、`project_thread_resolve` |
| 线程，各有状态和进度清单 | 线程会话，工具 `project_report`、`project_checklist`、`project_message_coordinator` |
| 线程之间互发消息（仅当工作互相依赖） | 线程也能用 `project_thread_list`、`project_thread_read`、`project_thread_message` |
| 线程标题随目标变化而改名 | `project_thread_rename`（线程改自己的，协调者改任意线程），界面里也能重命名，会话标题同步 |
| 回复里附带交付的文件 | `project_report` 的 `files`，线程卡片上显示下载链接 |
| 搁置线程并设提醒 | 界面里“稍后提醒”（1、3、7 天），到期后回到“需要你处理”；线程再次汇报或收到消息会取消提醒 |
| 线程状态 working / blocked / review_ready / done / failed / stopped | 相同；`stopped` 指会话停了却没汇报，另外会显示“等待审批”“等待回答” |
| 共享记忆（markdown 加 MEMORY.md 索引） | `project_memory_read`、`project_memory_write`，索引随上下文注入每个会话 |
| 项目共享文件夹 | 共享文件夹，线程用 `project_file_save` 放入文件，界面里可上传、下载 |
| 解决（resolve）线程 | 界面里“标记为已解决”，或协调者用 `project_thread_resolve`；线程再次汇报或收到消息会自动重新打开 |

## 工作原理

- **Host 半**（`src/index.ts`）：项目状态存在 `$DSH_HOME/projects/<id>/`（`project.json`、`memory/`、`files/`）。线程和协调者都是用 `ctx.sessionController` 创建的普通 dsh 会话，所以审批、沙箱、模型选择、会话历史全部沿用 dsh 自己的。
- **提示词**：属于项目的会话会多出一段系统提示词（角色规则加项目指令）和一段运行时上下文（记忆索引，协调者还有线程列表）。其它会话不受影响。
- **工具**：按角色只对项目会话可见（`AgentToolRegistry`）。
- **汇报**：线程调用 `project_report` 后，状态记入项目，并作为一条消息送到协调者会话。线程要结束却没汇报时，会被提醒一次（`agent/turn-stopping`）。
- **Client 半**（`src/client`）：在侧栏 `sidebar.panellist` 注册“项目”，在 `main` 槽位注册页面，通过 `/dsh-projects/api/*` 和 Host 半通信。接口只允许 owner 访问，写操作要带 `x-dsh-projects` 头。
- 共享文件夹在工作目录之外，沙箱默认不让线程直接写，所以线程先在工作目录写好，再用 `project_file_save` 复制进去。

配置项只有一个：在 profile 的 `cordis.patch.yml` 里可以改存放位置。

```yaml
- id: dsh-projects
  name: dsh-projects
  config:
    root: /path/to/projects
```

## 开发

```sh
npm install
npm run typecheck
npm test          # 存储和 HTTP 接口的单元测试
npm run build     # 生成 lib/index.js 和 lib/client.js
npm run check     # 校验 client bundle 是否符合 dsh 的加载约定
npm run e2e       # 端到端：用真实浏览器操作一个正在运行的 dsh
```

端到端测试需要先启动 `dsh web --no-open`，把它打印的带 token 的地址放进 `DSH_URL`，并且本机装有 Playwright 和 Chromium。`npm run e2e -- ui en` 只跑不需要模型的部分（上传下载、记忆、设置、删除项目、英文界面）；加上 `threads` 会用真实模型开线程，会消耗 token。测试只创建名字以 “E2E” 开头的项目，跑完会删掉。

Client bundle 只能把 dsh Web 外壳提供的模块留作外部依赖，清单在 `scripts/platform.mjs`，来源是 deepseek-harness 的 `packages/client/web/src/platform.ts`。dsh 仍是开发者预览版，插件接口变动时以它的源码为准。

## 已知限制

- 协调者读不到线程的完整对话，只读汇报；要看细节请打开线程会话。
- 线程和协调者互发消息没有频率限制，靠提示词约束。
- 界面目前有中文和英文两种语言。
- 删除项目会先停掉它正在运行的会话，再删除它的记忆和共享文件；会话记录和工作目录会保留，所以 dsh 侧栏的工作区列表里仍能看到。
- 协调者只能把已完成或失败的线程标记为已解决；待查看和等待你的线程留给你处理。
- 项目里的线程共用一个工作目录，同时改同一个文件会互相覆盖，交代任务时要分好各自负责的文件。
- 提醒到期后线程回到“需要你处理”，不会另外弹通知。
- 只支持 Web 组合（`dsh web`），`headless` 等没有会话控制器的 profile 用不了。
