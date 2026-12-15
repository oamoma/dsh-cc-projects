/** Model-facing tools, shown only to Sessions that belong to a project, by role. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
import type { ProjectRuntime } from './runtime.ts'
import { CHECK_STATES, ProjectError, THREAD_STATES, type ProjectStore, type SessionRole, type ThreadRecord } from './store.ts'

const SHARED_TOOLS = ['project_memory_read', 'project_memory_write', 'project_file_save'] as const
const COORDINATOR_TOOLS = ['project_thread_start', 'project_thread_message', 'project_thread_list', ...SHARED_TOOLS] as const
const THREAD_TOOLS = ['project_report', 'project_checklist', 'project_message_coordinator', ...SHARED_TOOLS] as const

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
    description: 'Send a message to an existing thread of this project, to add follow-up work, answer its question or redirect it. A running thread reads it at its next step; an idle thread starts working again. Does not wait for a reply.',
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
    name: 'project_report',
    host: 'independent',
    description: 'Report this thread\'s state and a short summary to the project. Call it once before you stop. The coordinator and the person read this report instead of the whole session, so lead with the outcome and name any file you delivered.',
    parameters: {
      state: { type: 'string', required: true, enum: [...REPORT_STATES], description: 'review_ready (delivered, waiting for review) | done (nothing left) | blocked (need an answer) | failed (could not do it).' },
      summary: { type: 'string', required: true, description: 'One to four sentences. For blocked, say exactly what you need and from whom.' },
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
      const saved = store.fileImport(role.project.id, args.from, args.as)
      return { ...saved, shared_folder: store.filesDir(role.project.id) }
    }),
  })), 'dsh-projects.project_file_save')

  const sync = (agent: Agent): void => {
    const role = store.roleOf(agent.id)
    tools.set(agent, role === undefined ? [] : role.role === 'coordinator' ? COORDINATOR_TOOLS : THREAD_TOOLS)
  }
  const syncAll = (): void => { for (const agent of ctx.agents.list()) sync(agent) }
  ctx.on('agent/created', ({ agent }) => { sync(agent); return undefined })
  ctx.on('dsh-projects/roles-changed', syncAll)
  // Including after registration lets a name conflict fail this plugin at load.
  ctx.tools.include(tools)
  // Agents created before this plugin loaded receive no creation event.
  syncAll()
}
