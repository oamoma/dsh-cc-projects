/** Model-facing tools, shown only to Sessions that belong to a project, by role. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
import type { ProjectRuntime } from './runtime.ts'
import { CHECK_STATES, ProjectError, THREAD_STATES, type ProjectStore, type SessionRole, type ThreadRecord } from './store.ts'

const SHARED_TOOLS = ['project_memory_read', 'project_memory_write', 'project_file_save'] as const
const BOTH_ROLES = ['project_decision', 'project_thread_message', 'project_thread_list', 'project_thread_read', 'project_thread_rename', ...SHARED_TOOLS] as const
const COORDINATOR_TOOLS = ['project_thread_start', 'project_thread_resolve', ...BOTH_ROLES] as const
const THREAD_TOOLS = ['project_report', 'project_checklist', 'project_message_coordinator', ...BOTH_ROLES] as const
/** Offered only where threads are isolated: to the coordinator of such a project, and to a thread with a branch. */
const MERGE_TOOL = 'project_thread_merge'
const SYNC_TOOL = 'project_sync'

/** States a thread may report; `working` is what a thread is while it runs, so it is not reported. */
const REPORT_STATES = THREAD_STATES.filter(state => state !== 'working')

const text = (value: unknown) => [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }]

function threadView(thread: ThreadRecord, running: boolean) {
  return {
    id: thread.id,
    title: thread.title,
    state: thread.state,
    running,
    resolved: thread.resolved,
    summary: thread.summary,
    files: [...(thread.files ?? [])],
    ...(thread.branch === undefined ? {} : { branch: thread.branch, merge: thread.head === thread.base ? 'no changes' : thread.head === thread.mergedHead ? 'merged' : 'not merged' }),
    checklist: thread.checklist.map(item => `[${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '~' : ' '}] ${item.content}`),
    session_id: thread.sessionId,
  }
}

/**
 * Register the project tools and keep each agent's visible set in step with its project role.
 * @param ctx - plugin context carrying `tools` and `agents`.
 * @param store - durable project state.
 * @param runtime - session operations.
 */
export function registerTools(ctx: Context, store: ProjectStore, runtime: ProjectRuntime): void {
  const tools = new AgentToolRegistry()

  const roleOf = (agent: Agent | undefined, tool: string): SessionRole => {
    if (agent === undefined) throw new ToolContextUnavailableError(`${tool} requires a calling agent`)
    const role = store.roleOf(agent.id)
    if (role === undefined) throw new ToolContextUnavailableError(`${tool} is only available in a project session`)
    return role
  }
  /** Project errors are the model's to correct, so they surface as argument errors with their message. */
  const guarded = async <T>(work: () => T | Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (error: unknown) {
      if (error instanceof ProjectError) throw new ToolArgsError([error.message])
      throw error
    }
  }
  const json = { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args: unknown, value: unknown) => text(value) } as const

  ctx.effect(() => tools.register(defineTool({
    name: 'project_thread_start',
    host: 'independent',
    description: 'Start a new thread of this project: an independent session that works on one goal in the project working directory and reports back. The thread sees only the brief, so make it self-contained. Returns at once; the thread\'s report arrives later as a message.',
    parameters: {
      title: { type: 'string', required: true, description: 'Three to six words naming the goal, verb first, such as "Fix Safari export button".' },
      brief: { type: 'string', required: true, description: 'What to do, what is already known, and what done looks like.' },
    },
    output: json,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Start project thread', rawInput: args.title, content: text(args.brief) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, 'project_thread_start')
      const thread = await runtime.startThread(role.project.id, args, { kind: 'agent', agent: exec.agent! })
      return { thread_id: thread.id, session_id: thread.sessionId, state: thread.state }
    }),
  })), 'dsh-projects.project_thread_start')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_thread_message',
    host: 'independent',
    description: 'Send a message to an existing thread of this project, to add follow-up work, answer its question or redirect it. From a thread, use it only when your work and that thread\'s work depend on each other. A running thread reads it at its next step; an idle thread starts working again, and a resolved one is reopened. Does not wait for a reply.',
    parameters: {
      thread_id: { type: 'string', required: true, description: 'Thread handle such as "t2", from project_thread_list.' },
      message: { type: 'string', required: true, description: 'The message, self-contained.' },
    },
    output: json,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Message project thread', rawInput: args.thread_id, content: text(args.message) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, 'project_thread_message')
      const messageId = await runtime.messageThread(role.project.id, args.thread_id, args.message, { kind: 'agent', agent: exec.agent! })
      return { message_id: messageId }
    }),
  })), 'dsh-projects.project_thread_message')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_thread_list',
    host: 'independent',
    description: 'List the threads of this project with their state, latest summary and checklist.',
    parameters: {
      include_resolved: { type: 'boolean', description: 'Also list resolved threads. Defaults to false.' },
    },
    output: json,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, 'project_thread_list')
      const threads = role.project.threads.filter(thread => args.include_resolved === true || !thread.resolved)
      return { threads: threads.map(thread => threadView(thread, runtime.isRunning(thread.sessionId))) }
    }),
  })), 'dsh-projects.project_thread_list')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_thread_read',
    host: 'independent',
    description: 'Read one thread of this project: its brief, state, checklist and every report it has made, oldest first.',
    parameters: {
      thread_id: { type: 'string', required: true, description: 'Thread handle such as "t2", from project_thread_list.' },
    },
    output: json,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, 'project_thread_read')
      const thread = store.thread(role.project.id, args.thread_id)
      return {
        ...threadView(thread, runtime.isRunning(thread.sessionId)),
        brief: thread.brief,
        started_by: thread.startedBy,
        reports: thread.reports.map(report => ({ at: new Date(report.at).toISOString(), state: report.state, summary: report.summary, files: [...(report.files ?? [])] })),
      }
    }),
  })), 'dsh-projects.project_thread_read')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_thread_rename',
    host: 'independent',
    description: 'Set a thread\'s title, the name the person sees in the project\'s thread list. Rename when the goal changed or narrowed and the title no longer says what the thread is working on. A thread renames itself; the coordinator names the thread.',
    parameters: {
      title: { type: 'string', required: true, description: 'Three to six words naming the goal, verb first.' },
      thread_id: { type: 'string', description: 'Thread handle such as "t2". Required for the coordinator; a thread leaves it out.' },
    },
    output: json,
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, 'project_thread_rename')
      if (role.role === 'thread' && args.thread_id !== undefined && args.thread_id !== role.thread.id) {
        throw new ToolArgsError(['a thread can only rename itself'])
      }
      const threadId = role.role === 'thread' ? role.thread.id : args.thread_id
      if (threadId === undefined) throw new ToolArgsError(['thread_id is required'])
      const thread = await runtime.renameThread(role.project.id, threadId, args.title)
      return { thread_id: thread.id, title: thread.title }
    }),
  })), 'dsh-projects.project_thread_rename')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_thread_resolve',
    host: 'independent',
    description: 'Resolve a done or failed thread, or reopen a resolved one. A resolved thread is hidden from the person\'s list. Resolve only when nothing is left for the thread or the person to do; a thread that is review_ready, blocked or working cannot be resolved here.',
    parameters: {
      thread_id: { type: 'string', required: true, description: 'Thread handle such as "t2", from project_thread_list.' },
      resolved: { type: 'boolean', required: true, description: 'true resolves, false reopens.' },
    },
    output: json,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, 'project_thread_resolve')
      if (role.role !== 'coordinator') throw new ToolContextUnavailableError('project_thread_resolve is only available to the coordinator')
      const current = store.thread(role.project.id, args.thread_id)
      // Only finished work is put away for the person; what waits on them stays in their list until they act.
      if (args.resolved && current.state !== 'done' && current.state !== 'failed') {
        throw new ToolArgsError([`thread ${current.id} is ${current.state}; only a done or failed thread can be resolved here. A thread that is review_ready or blocked waits on the person, who resolves it from the Projects panel.`])
      }
      const thread = store.setResolved(role.project.id, args.thread_id, args.resolved)
      return { thread_id: thread.id, resolved: thread.resolved }
    }),
  })), 'dsh-projects.project_thread_resolve')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_report',
    host: 'independent',
    description: 'Report this thread\'s state and a short summary to the project. Call it once before you stop. The coordinator and the person read this report instead of the whole session, so lead with the outcome and name any file you delivered.',
    parameters: {
      state: { type: 'string', required: true, enum: [...REPORT_STATES], description: 'review_ready (delivered, waiting for review) | done (nothing left) | blocked (need an answer) | failed (could not do it).' },
      summary: { type: 'string', required: true, description: 'One to four sentences. For blocked, say exactly what you need and from whom.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Paths in the shared folder of the files this report delivers, as project_file_save returned them. The person gets a download link for each.' },
    },
    output: json,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Report to project', rawInput: args.state, content: text(args.summary) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, 'project_report')
      if (role.role !== 'thread') throw new ToolContextUnavailableError('project_report is only available in a thread')
      const thread = await runtime.report(role.project.id, role.thread.id, args, exec.agent!)
      return { thread_id: thread.id, state: thread.state }
    }),
  })), 'dsh-projects.project_report')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_decision',
    host: 'independent',
    description: 'Put a multiple choice decision in front of the person as a card on the project page: one question, two to four options, one recommended. Use it when you cannot go on without the person choosing, or when the choice changes their goal or cannot be undone. Ask once and end your turn; the pick arrives later as a message. In a thread this also reports the thread as blocked, so do not call project_report after it.',
    parameters: {
      question: { type: 'string', required: true, description: 'The question, in about twelve words, in the person\'s language.' },
      options: {
        type: 'array',
        required: true,
        description: 'Two to four options.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', required: true, description: 'Option name, a few words.' },
            consequence: { type: 'string', required: true, description: 'What happens if the person picks it, in one sentence.' },
          },
        },
      },
      recommended: { type: 'number', required: true, description: 'Index of the option you recommend, from 0.' },
      reason: { type: 'string', description: 'Why you recommend it, in one sentence.' },
    },
    output: json,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Ask the person to decide', content: text(args.question) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, 'project_decision')
      const decision = await runtime.askDecision(role.project.id, args, exec.agent!)
      return { decision_id: decision.id, asked: true, next: 'End your turn now. The person\'s pick arrives as a message.' }
    }),
  })), 'dsh-projects.project_decision')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_checklist',
    host: 'independent',
    description: 'Show this thread\'s progress as a checklist the person sees on the project page. Each call replaces the whole list. Post it when you start and update it as each step completes.',
    parameters: {
      items: {
        type: 'array',
        required: true,
        description: 'The complete checklist, in the order the work happens.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            content: { type: 'string', required: true, description: 'One step, as a short line.' },
            status: { type: 'string', required: true, enum: [...CHECK_STATES], description: 'pending | in_progress | completed.' },
          },
        },
      },
    },
    output: json,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, 'project_checklist')
      if (role.role !== 'thread') throw new ToolContextUnavailableError('project_checklist is only available in a thread')
      const thread = store.setChecklist(role.project.id, role.thread.id, args.items)
      return { items: thread.checklist.length, completed: thread.checklist.filter(item => item.status === 'completed').length }
    }),
  })), 'dsh-projects.project_checklist')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_message_coordinator',
    host: 'independent',
    description: 'Send a message to the project coordinator, for something it must act on now, such as work that belongs in another thread. Do not use it for status: the coordinator already receives your project_report.',
    parameters: {
      message: { type: 'string', required: true, description: 'What you need, with only the background it takes.' },
    },
    output: json,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Message project coordinator', content: text(args.message) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, 'project_message_coordinator')
      if (role.role !== 'thread') throw new ToolContextUnavailableError('project_message_coordinator is only available in a thread')
      const sent = await runtime.messageCoordinator(
        role.project.id, args.message, { kind: 'agent', agent: exec.agent! },
        `Thread ${role.thread.id} "${role.thread.title}" sent a message:\n`,
      )
      return { message_id: sent.messageId }
    }),
  })), 'dsh-projects.project_message_coordinator')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_memory_read',
    host: 'independent',
    description: 'Read the project\'s shared memory. Without a path, lists every memory document; with a path, returns that document.',
    parameters: {
      path: { type: 'string', description: 'Document path inside the memory folder, such as "MEMORY.md" or "deploy.md". Omit to list documents.' },
    },
    output: json,
    execute: (args, exec) => guarded((): Record<string, JsonValue> => {
      const role = roleOf(exec.agent, 'project_memory_read')
      if (args.path === undefined || args.path.trim() === '') {
        return { documents: store.memoryList(role.project.id).map(entry => ({ path: entry.path, bytes: entry.size })) }
      }
      return { path: args.path, content: store.memoryRead(role.project.id, args.path) }
    }),
  })), 'dsh-projects.project_memory_read')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_memory_write',
    host: 'independent',
    description: 'Write a document of the project\'s shared memory, which every thread of the project reads. Keep one markdown document per subject and update it in place; a new document gets a pointer line in MEMORY.md automatically. Empty content deletes the document.',
    parameters: {
      path: { type: 'string', required: true, description: 'Document path ending in .md, such as "deploy.md". "MEMORY.md" is the index.' },
      content: { type: 'string', required: true, description: 'The full new text, or the text to add when mode is append.' },
      mode: { type: 'string', enum: ['replace', 'append'], description: 'replace (default) writes the whole document; append adds to its end.' },
    },
    output: json,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Write project memory', rawInput: args.path, content: text(args.content) }),
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, 'project_memory_write')
      if (args.content.trim() === '' && args.mode !== 'append') {
        store.memoryDelete(role.project.id, args.path)
        return { path: args.path, deleted: true }
      }
      return store.memoryWrite(role.project.id, args.path, args.content, args.mode === 'append' ? 'append' : 'replace')
    }),
  })), 'dsh-projects.project_memory_write')

  ctx.effect(() => tools.register(defineTool({
    name: 'project_file_save',
    host: 'independent',
    description: 'Copy a file from the project working directory into the project\'s shared folder, where the person and every other thread can get it. Write the file in the working directory first, then save it here. Without "from", lists the shared folder.',
    parameters: {
      from: { type: 'string', description: 'Path of the file to share, absolute or relative to the project working directory. Omit to list the shared folder.' },
      as: { type: 'string', description: 'Path inside the shared folder, such as "reports/summary.md". Defaults to the file\'s own name.' },
    },
    output: json,
    execute: (args, exec) => guarded((): Record<string, JsonValue> => {
      const role = roleOf(exec.agent, 'project_file_save')
      if (args.from === undefined || args.from.trim() === '') {
        return { shared_folder: store.filesDir(role.project.id), files: store.filesList(role.project.id).map(entry => ({ path: entry.path, bytes: entry.size })) }
      }
      const saved = store.fileImport(role.project.id, args.from, args.as, role.role === 'thread' ? role.thread.worktree : undefined)
      return { ...saved, shared_folder: store.filesDir(role.project.id) }
    }),
  })), 'dsh-projects.project_file_save')

  ctx.effect(() => tools.register(defineTool({
    name: MERGE_TOOL,
    host: 'independent',
    description: 'Merge a thread\'s branch into the branch checked out in the project\'s working directory. Use it after the thread reported, when its work should land. A merge that conflicts changes nothing and says which files conflict.',
    parameters: {
      thread_id: { type: 'string', required: true, description: 'Thread handle such as "t2", from project_thread_list.' },
    },
    output: json,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Merge project thread', rawInput: args.thread_id }),
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, MERGE_TOOL)
      if (role.role !== 'coordinator') throw new ToolContextUnavailableError(`${MERGE_TOOL} is only available to the coordinator`)
      const merged = runtime.mergeThread(role.project.id, args.thread_id)
      return { thread_id: merged.thread.id, merged_into: merged.into, commits: merged.commits }
    }),
  })), `dsh-projects.${MERGE_TOOL}`)

  ctx.effect(() => tools.register(defineTool({
    name: SYNC_TOOL,
    host: 'independent',
    description: 'Bring newer work into your working directory: the project\'s branch as it is now, or another thread\'s reported work. Your own changes are committed first. If files conflict they are left with conflict markers for you to fix; calling project_report afterwards concludes the merge.',
    parameters: {
      from_thread: { type: 'string', description: 'Another thread\'s handle such as "t2", to bring in what it has reported. Omit to bring in the project\'s branch.' },
    },
    output: json,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, SYNC_TOOL)
      if (role.role !== 'thread') throw new ToolContextUnavailableError(`${SYNC_TOOL} is only available in a thread`)
      const result = runtime.syncThread(role.project.id, role.thread.id, args.from_thread === undefined || args.from_thread.trim() === '' ? undefined : args.from_thread)
      return { brought_in: result.from, conflicts: result.conflicts, clean: result.conflicts.length === 0 }
    }),
  })), `dsh-projects.${SYNC_TOOL}`)

  // dsh's own wait tool would hold the coordinator's turn open and spend a model step on every timeout.
  // A thread's report already starts a new turn for the coordinator, so it is refused there.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'wait_agent' && exec.agent !== undefined && store.roleOf(exec.agent.id)?.role === 'coordinator') {
      return { kind: 'deny', reason: 'The project coordinator does not wait for threads. Tell the person what you handed off and end your turn; each thread\'s report arrives as a message and starts a new turn for you.' }
    }
    return next()
  })

  const sync = (agent: Agent): void => {
    const role = store.roleOf(agent.id)
    if (role === undefined) tools.set(agent, [])
    else if (role.role === 'coordinator') tools.set(agent, role.project.isolation === true ? [...COORDINATOR_TOOLS, MERGE_TOOL] : COORDINATOR_TOOLS)
    else tools.set(agent, role.thread.worktree === undefined ? THREAD_TOOLS : [...THREAD_TOOLS, SYNC_TOOL])
  }
  const syncAll = (): void => { for (const agent of ctx.agents.list()) sync(agent) }
  ctx.on('agent/created', ({ agent }) => { sync(agent); return undefined })
  ctx.on('dsh-projects/roles-changed', syncAll)
  // Including after registration lets a name conflict fail this plugin at load.
  ctx.tools.include(tools)
  // Agents created before this plugin loaded receive no creation event.
  syncAll()
}
