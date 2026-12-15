/** Bridges project records to live dsh Sessions: creating them, delivering messages, tracking who is running. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workspace'
import type { SessionActivity } from './http.ts'
import { REPORT_REMINDER, reportNotice, threadBrief } from './prompts.ts'
import { ProjectError, type ProjectRecord, type ProjectStore, type ThreadRecord, type ThreadState } from './store.ts'

const asSessionId = (value: string): SessionId => value as SessionId

/** Who is speaking: another project session, or the person through the Projects panel. */
export type Sender = { readonly kind: 'agent'; readonly agent: Agent } | { readonly kind: 'user' }

export class ProjectRuntime {
  /** Threads that called project_report since their current turn started. */
  private readonly reported = new Set<string>()
  /** Threads already reminded in their current turn, so a thread that ignores the reminder can still stop. */
  private readonly reminded = new Set<string>()
  private readonly ctx: Context
  private readonly store: ProjectStore

  /**
   * @param ctx - plugin context carrying the session controller, agents, session store and workspace registry.
   * @param store - durable project state.
   */
  constructor(ctx: Context, store: ProjectStore) {
    this.ctx = ctx
    this.store = store
  }

  /** Whether the Session's agent is live and running a turn right now. */
  isRunning(sessionId: string): boolean {
    return this.ctx.agents.get(asSessionId(sessionId))?.status === 'running'
  }

  /** Whether the Session is running and, if so, whether it waits on the person for an approval or an answer. */
  async activity(sessionId: string): Promise<SessionActivity> {
    if (!this.isRunning(sessionId)) return { running: false, waiting: null }
    try {
      const state = await this.ctx.sessionController.state({ sessionId: asSessionId(sessionId) }, AbortSignal.timeout(2000))
      return { running: true, waiting: state.pendingInput[0] ?? null }
    } catch {
      return { running: true, waiting: null }
    }
  }

  private message(text: string, sender: Sender) {
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: sender.kind === 'agent'
        ? { kind: 'agent-message', form: 'relay', senderSessionId: sender.agent.id }
        : { kind: 'user' },
    })
  }

  private async agentOf(sessionId: string): Promise<Agent> {
    const found = await this.ctx.sessionController.resolveAgent(asSessionId(sessionId))
    if ('error' in found) throw found.error
    return found.agent
  }

  /** Create a Session in the project's working directory, list it in that Workspace and name it. */
  private async createSession(project: ProjectRecord, title: string): Promise<Agent> {
    const sessionId = asSessionId(`session-${randomUUID()}`)
    // Created outside the calling agent's driver chain: a thread is an independent Session, not a subagent.
    return this.ctx.agents.withoutInitiator(async () => {
      await this.ctx.sessionController.create({ sessionId, cwd: project.cwd })
      const agent = await this.agentOf(sessionId)
      try {
        const registry = this.ctx.workspaceRegistry
        const workspace = await registry.resolveByPath(project.cwd) ?? await registry.create(project.cwd, project.name)
        await workspace.attachSession(sessionId)
      } catch (error: unknown) {
        this.ctx.logger.warn(`dsh-projects: session ${sessionId} did not join the workspace at ${project.cwd}: ${String(error)}`)
      }
      try {
        this.ctx.get('sessionTitle')?.rename(agent.session, title)
      } catch (error: unknown) {
        this.ctx.logger.warn(`dsh-projects: session ${sessionId} was not named: ${String(error)}`)
      }
      return agent
    })
  }

  private async deliver(agent: Agent, text: string, sender: Sender, mode: 'followup' | 'steer'): Promise<string> {
    const message = this.message(text, sender)
    this.ctx.agents.withoutInitiator(() => {
      if (mode === 'followup') agent.followup(message)
      else agent.steer(message)
    })
    await this.ctx.sessions.flush(agent.session)
    return message.id
  }

  /**
   * The project's coordinator Session, created on first use.
   * @param projectId - project identity.
   * @param title - name for the new Session; ignored when the coordinator already exists.
   * @returns the coordinator's Session id.
   */
  async ensureCoordinator(projectId: string, title?: string): Promise<string> {
    const project = this.store.get(projectId)
    if (project.coordinatorSessionId !== undefined) return project.coordinatorSessionId
    const agent = await this.createSession(project, title === undefined || title.trim() === '' ? `${project.name} · coordinator` : title.trim())
    this.store.setCoordinator(projectId, agent.id)
    this.ctx.emit('dsh-projects/roles-changed')
    return agent.id
  }

  /**
   * Start a thread: a new Session that receives the brief as its first message and begins working.
   * @param projectId - project identity.
   * @param input - title and self-contained brief.
   * @param sender - the coordinator's agent, or the person.
   * @returns the stored thread.
   */
  async startThread(projectId: string, input: { title: string; brief: string }, sender: Sender): Promise<ThreadRecord> {
    const project = this.store.get(projectId)
    const title = input.title.trim()
    const brief = input.brief.trim()
    if (title === '') throw new ProjectError('invalid', 'a thread needs a title')
    if (brief === '') throw new ProjectError('invalid', 'a thread needs a brief that says what to do')
    const startedBy = sender.kind === 'agent' ? 'coordinator' : 'user'
    const agent = await this.createSession(project, title)
    const thread = this.store.addThread(projectId, { sessionId: agent.id, title, brief, startedBy })
    this.ctx.emit('dsh-projects/roles-changed')
    await this.deliver(agent, threadBrief(project, title, brief, startedBy), sender, 'followup')
    return thread
  }

  /**
   * Send a message into a thread. A running thread reads it at its next step; an idle one starts a turn.
   * @returns the accepted message id.
   */
  async messageThread(projectId: string, threadId: string, text: string, sender: Sender): Promise<string> {
    const thread = this.store.thread(projectId, threadId)
    if (text.trim() === '') throw new ProjectError('invalid', 'the message is empty')
    let prefix = ''
    if (sender.kind === 'agent') {
      if (sender.agent.id === thread.sessionId) throw new ProjectError('invalid', 'a thread cannot message itself')
      const from = this.store.roleOf(sender.agent.id)
      prefix = from?.role === 'thread'
        ? `Thread ${from.thread.id} "${from.thread.title}" of this project sent a message:\n`
        : 'The project coordinator sent a message:\n'
    }
    const agent = await this.agentOf(thread.sessionId)
    const id = await this.deliver(agent, `${prefix}${text}`, sender, 'steer')
    if (thread.state !== 'working') this.store.setState(projectId, threadId, 'working')
    // New work for a thread that was put away brings it back into view.
    if (thread.resolved) this.store.setResolved(projectId, threadId, false)
    if (thread.remindAt !== undefined) this.store.setReminder(projectId, threadId, undefined)
    return id
  }

  /**
   * Send a message to the coordinator, creating it when the project has none yet.
   * @returns the accepted message id and the coordinator's Session id.
   */
  async messageCoordinator(projectId: string, text: string, sender: Sender, prefix = '', title?: string): Promise<{ messageId: string; sessionId: string }> {
    if (text.trim() === '') throw new ProjectError('invalid', 'the message is empty')
    const sessionId = await this.ensureCoordinator(projectId, title)
    const agent = await this.agentOf(sessionId)
    return { messageId: await this.deliver(agent, `${prefix}${text}`, sender, 'steer'), sessionId }
  }

  /**
   * Record a thread's report and tell the coordinator, when the project has one.
   * @param agent - the reporting thread's agent.
   */
  async report(projectId: string, threadId: string, report: { state: ThreadState; summary: string; files?: readonly string[] }, agent: Agent): Promise<ThreadRecord> {
    if (report.summary.trim() === '') throw new ProjectError('invalid', 'a report needs a summary')
    const thread = this.store.report(projectId, threadId, report)
    this.reported.add(thread.sessionId)
    const project = this.store.get(projectId)
    if (project.coordinatorSessionId !== undefined) {
      try {
        const coordinator = await this.agentOf(project.coordinatorSessionId)
        await this.deliver(coordinator, reportNotice(thread), { kind: 'agent', agent }, 'steer')
      } catch (error: unknown) {
        // The report is stored and shown in the panel; only the coordinator's notice was lost.
        this.ctx.logger.warn(`dsh-projects: coordinator of "${projectId}" did not receive the report of ${threadId}: ${String(error)}`)
      }
    }
    return thread
  }

  /** Cancel a Session's running turn, if it has one. Its pending messages stay queued. */
  stopSession(sessionId: string): boolean {
    if (!this.isRunning(sessionId)) return false
    try {
      this.ctx.sessionController.cancel({ sessionId: asSessionId(sessionId) })
      return true
    } catch (error: unknown) {
      this.ctx.logger.warn(`dsh-projects: session ${sessionId} was not stopped: ${String(error)}`)
      return false
    }
  }

  /** Stop every running Session of a project, as when the project is deleted. */
  stopProject(projectId: string): number {
    const project = this.store.get(projectId)
    const sessions = [...(project.coordinatorSessionId === undefined ? [] : [project.coordinatorSessionId]), ...project.threads.map(thread => thread.sessionId)]
    return sessions.filter(sessionId => this.stopSession(sessionId)).length
  }

  /**
   * Rename a thread and the Session that runs it.
   * @returns the stored thread.
   */
  async renameThread(projectId: string, threadId: string, title: string): Promise<ThreadRecord> {
    const thread = this.store.renameThread(projectId, threadId, title)
    try {
      const agent = await this.agentOf(thread.sessionId)
      this.ctx.get('sessionTitle')?.rename(agent.session, thread.title)
    } catch (error: unknown) {
      this.ctx.logger.warn(`dsh-projects: session of ${threadId} was not renamed: ${String(error)}`)
    }
    this.ctx.emit('dsh-projects/roles-changed')
    return thread
  }

  /** Wire turn tracking: a thread that works again is `working`, and one that stops silently is asked to report. */
  observe(): void {
    this.ctx.on('agent/status', ({ agent, status }) => {
      const role = this.store.roleOf(agent.id)
      if (role === undefined) return
      if (role.role === 'thread' && status === 'running') {
        this.reported.delete(agent.id)
        this.reminded.delete(agent.id)
        if (role.thread.state !== 'working') this.store.setState(role.project.id, role.thread.id, 'working')
      }
      this.ctx.emit('dsh-projects/activity')
    })
    this.ctx.on('agent/turn-stopping', ({ agent }) => {
      const role = this.store.roleOf(agent.id)
      if (role?.role !== 'thread' || this.reported.has(agent.id) || this.reminded.has(agent.id)) return
      this.reminded.add(agent.id)
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: REPORT_REMINDER }],
        source: { kind: 'dsh-projects', form: 'notice', summary: 'Project thread asked to report before stopping' },
      }))
    })
    this.ctx.on('agent/disposed', ({ agent }) => {
      this.reported.delete(agent.id)
      this.reminded.delete(agent.id)
    })
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Context the projects plugin adds on its own behalf. */
    'dsh-projects': { kind: 'dsh-projects' } & ContextFormed
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** A Session gained or lost a project role, so per-agent tools and prompt sections must be recomputed. */
    'dsh-projects/roles-changed'(): void
    /** A project Session started or stopped running. */
    'dsh-projects/activity'(): void
  }
}
