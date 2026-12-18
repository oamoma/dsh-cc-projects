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
import { DECISION_ANSWER_PREFIX, decisionAnswer, decisionNotice, REPORT_REMINDER, reportNotice, threadBrief } from './prompts.ts'
import { join } from 'node:path'
import * as git from './git.ts'
import { ProjectError, type Decision, type DecisionOption, type ProjectRecord, type ProjectStore, type ThreadRecord, type ThreadState } from './store.ts'

const asSessionId = (value: string): SessionId => value as SessionId

/** Who is speaking: another project session, or the person through the Projects panel. */
export type Sender = { readonly kind: 'agent'; readonly agent: Agent } | { readonly kind: 'user' }

export class ProjectRuntime {
  /** Threads that called project_report since their current turn started. */
  private readonly reported = new Set<string>()
  /** Threads already reminded in their current turn, so a thread that ignores the reminder can still stop. */
  private readonly reminded = new Set<string>()
  /** The coordinator's latest words in its open turn, by Session. */
  private readonly saying = new Map<string, string>()
  /** Whether each isolated thread's Session is currently listed in the sidebar; absent means listed. */
  private readonly shown = new Map<string, boolean>()
  /** What the person sent the coordinator that it has not started on yet, by project, oldest first. */
  private readonly waiting = new Map<string, { id: string; text: string; at: number }[]>()
  private reconciling: Promise<void> = Promise.resolve()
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
  private async createSession(project: ProjectRecord, title: string, cwd = project.cwd): Promise<Agent> {
    const sessionId = asSessionId(`session-${randomUUID()}`)
    // Created outside the calling agent's driver chain: a thread is an independent Session, not a subagent.
    return this.ctx.agents.withoutInitiator(async () => {
      await this.ctx.sessionController.create({ sessionId, cwd })
      const agent = await this.agentOf(sessionId)
      try {
        // A Workspace lists the Sessions of one directory. An isolated thread has a directory of its own,
        // so it gets a Workspace of its own, named after the project and the thread.
        const registry = this.ctx.workspaceRegistry
        const workspace = await registry.resolveByPath(cwd) ?? await registry.create(cwd, cwd === project.cwd ? project.name : `${project.name} · ${title}`)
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
    const id = this.store.reserveThread(projectId)
    let isolated: { worktree: string; branch: string; base: string } | undefined
    if (project.isolation === true && git.canIsolate(project.cwd)) {
      const worktree = join(this.store.threadsDir(projectId), id)
      const branch = `dsh/${projectId}/${id}`
      try {
        isolated = { worktree, ...git.addWorktree(project.cwd, worktree, branch) }
      } catch (error: unknown) {
        throw new ProjectError('conflict', `could not create a worktree for the thread: ${error instanceof git.GitError ? error.output : String(error)}`)
      }
    }
    const agent = await this.createSession(project, title, isolated?.worktree)
    const thread = this.store.addThread(projectId, { id, sessionId: agent.id, title, brief, startedBy, ...isolated })
    this.ctx.emit('dsh-projects/roles-changed')
    // The project conversation shows a thread from the moment it starts, at the place it was started.
    this.store.chatAppend(projectId, { role: 'thread', kind: 'started', text: title, threadId: thread.id, threadTitle: title })
    await this.deliver(agent, threadBrief(project, title, brief, startedBy), sender, 'followup')
    return thread
  }

  /**
   * Send a message into a thread. A running thread reads it at its next step; an idle one starts a turn.
   * @returns the accepted message id.
   */
  async messageThread(projectId: string, threadId: string, text: string, sender: Sender, record = true): Promise<string> {
    const thread = this.store.thread(projectId, threadId)
    if (text.trim() === '') throw new ProjectError('invalid', 'the message is empty')
    let prefix = ''
    let note: { from: 'user' | 'coordinator' | 'thread'; fromThread?: string } = { from: 'user' }
    if (sender.kind === 'agent') {
      if (sender.agent.id === thread.sessionId) throw new ProjectError('invalid', 'a thread cannot message itself')
      const from = this.store.roleOf(sender.agent.id)
      note = from?.role === 'thread' ? { from: 'thread', fromThread: from.thread.id } : { from: 'coordinator' }
      prefix = from?.role === 'thread'
        ? `Thread ${from.thread.id} "${from.thread.title}" of this project sent a message:\n`
        : 'The project coordinator sent a message:\n'
    }
    // New work for a thread that was put away brings it back into view. An isolated thread's Session was archived
    // when it was resolved, and an archived Session does not wake, so it is restored before the message arrives.
    if (thread.resolved) {
      this.store.setResolved(projectId, threadId, false)
      await this.reconciling
    }
    const agent = await this.agentOf(thread.sessionId)
    const id = await this.deliver(agent, `${prefix}${text}`, sender, 'steer')
    if (record) this.store.addNote(projectId, threadId, { ...note, text })
    // What the coordinator passes on to a thread shows in the conversation, under the message it came from.
    if (record && note.from === 'coordinator') this.store.chatAppend(projectId, { role: 'coordinator', kind: 'routed', text, threadId: thread.id, threadTitle: thread.title })
    if (thread.state !== 'working') this.store.setState(projectId, threadId, 'working')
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
    // What a thread asks the coordinator belongs to the project conversation; the person's own words are
    // recorded when the coordinator's Session receives them, so typing there directly is covered too.
    if (sender.kind === 'agent') {
      const from = this.store.roleOf(sender.agent.id)
      if (from?.role === 'thread') this.store.chatAppend(projectId, { role: 'thread', text, threadId: from.thread.id, threadTitle: from.thread.title })
    }
    if (sender.kind === 'agent') return { messageId: await this.deliver(agent, `${prefix}${text}`, sender, 'steer'), sessionId }
    // What the person says reaches the coordinator at once: sent while it is busy, the message joins the turn in
    // progress at its next step instead of waiting behind it, so it can still change what that turn does and be
    // passed on to the thread it is about. It is written into the conversation here, when it is accepted, so it
    // shows in the order it was sent; the Session's own record of it is then skipped.
    const sent = { id: '', text: `${prefix}${text}`.trim(), at: Date.now() }
    this.waiting.set(projectId, [...(this.waiting.get(projectId) ?? []).filter(entry => Date.now() - entry.at < 600_000), sent])
    try {
      sent.id = await this.deliver(agent, `${prefix}${text}`, sender, 'steer')
    } catch (error: unknown) {
      this.settle(projectId, sent)
      throw error
    }
    this.store.chatAppend(projectId, { role: 'user', text: sent.text })
    return { messageId: sent.id, sessionId }
  }

  /** Whether the Session's record of a person's message is one this panel sent and already wrote down. */
  private settle(projectId: string, entry: { id: string; text: string } | undefined): boolean {
    if (entry === undefined) return false
    const rest = (this.waiting.get(projectId) ?? []).filter(candidate => candidate !== entry)
    if (rest.length === 0) this.waiting.delete(projectId)
    else this.waiting.set(projectId, rest)
    return true
  }

  /**
   * Record a thread's report and tell the coordinator, when the project has one.
   * @param agent - the reporting thread's agent.
   */
  async report(projectId: string, threadId: string, report: { state: ThreadState; summary: string; files?: readonly string[] }, agent: Agent): Promise<ThreadRecord> {
    if (report.summary.trim() === '') throw new ProjectError('invalid', 'a report needs a summary')
    // What a thread reports is what its branch holds: commit before the report is recorded.
    this.checkpoint(projectId, threadId)
    const thread = this.store.report(projectId, threadId, report)
    this.reported.add(thread.sessionId)
    // A thread that reports has moved on from a question it asked and got no answer to.
    if (report.state !== 'blocked') this.store.closeDecisions(projectId, threadId)
    this.store.chatAppend(projectId, {
      role: 'thread', text: report.summary, threadId: thread.id, threadTitle: thread.title, state: report.state,
      ...(report.files === undefined || report.files.length === 0 ? {} : { files: report.files }),
    })
    await this.tellCoordinator(projectId, threadId, reportNotice(thread), agent)
    return thread
  }

  private async tellCoordinator(projectId: string, threadId: string, text: string, agent: Agent): Promise<void> {
    const project = this.store.get(projectId)
    if (project.coordinatorSessionId === undefined) return
    try {
      const coordinator = await this.agentOf(project.coordinatorSessionId)
      await this.deliver(coordinator, text, { kind: 'agent', agent }, 'steer')
    } catch (error: unknown) {
      // The report is stored and shown in the panel; only the coordinator's notice was lost.
      this.ctx.logger.warn(`dsh-projects: coordinator of "${projectId}" did not receive the report of ${threadId}: ${String(error)}`)
    }
  }

  /**
   * Put a choice in front of the person. A thread that asks is blocked until the answer arrives.
   * @param agent - the asking session's agent: a thread, or the coordinator.
   * @returns the stored decision.
   */
  async askDecision(projectId: string, input: { question: string; options: readonly DecisionOption[]; recommended: number; reason?: string }, agent: Agent): Promise<Decision> {
    const role = this.store.roleOf(agent.id)
    const threadId = role?.role === 'thread' ? role.thread.id : undefined
    const decision = this.store.addDecision(projectId, { ...input, threadId })
    if (threadId === undefined) {
      this.store.chatAppend(projectId, { role: 'coordinator', kind: 'decision', decisionId: decision.id, text: decision.question })
      return decision
    }
    this.checkpoint(projectId, threadId)
    const thread = this.store.report(projectId, threadId, { state: 'blocked', summary: decision.question })
    this.reported.add(thread.sessionId)
    this.store.chatAppend(projectId, { role: 'thread', kind: 'decision', decisionId: decision.id, text: decision.question, threadId, threadTitle: thread.title, state: 'blocked' })
    await this.tellCoordinator(projectId, threadId, decisionNotice(thread, decision), agent)
    return decision
  }

  /**
   * Record the person's pick and tell whoever asked.
   * @param choice - index of the picked option.
   */
  async answerDecision(projectId: string, decisionId: string, choice: number): Promise<Decision> {
    const decision = this.store.answerDecision(projectId, decisionId, choice)
    const text = decisionAnswer(decision)
    if (decision.threadId === undefined) await this.messageCoordinator(projectId, text, { kind: 'user' })
    else await this.messageThread(projectId, decision.threadId, text, { kind: 'user' }, false)
    return decision
  }

  /**
   * Commit everything in an isolated thread's worktree to its branch.
   * @returns the thread, with its latest commit recorded; unchanged for a thread that shares the working directory.
   */
  checkpoint(projectId: string, threadId: string): ThreadRecord {
    const thread = this.store.thread(projectId, threadId)
    if (thread.worktree === undefined) return thread
    try {
      const result = git.checkpoint(thread.worktree, `${thread.title} (${thread.id})`)
      return result.head === thread.head ? thread : this.store.setCommits(projectId, threadId, { head: result.head })
    } catch (error: unknown) {
      const unresolved = git.conflicts(thread.worktree)
      if (unresolved.length > 0) {
        throw new ProjectError('conflict', `these files still have conflict markers: ${unresolved.join(', ')}. Resolve them, then report again.`)
      }
      throw new ProjectError('conflict', `could not commit the thread's work: ${error instanceof git.GitError ? error.output : String(error)}`)
    }
  }

  /**
   * Merge an isolated thread's branch into the branch checked out in the project's working directory.
   * @returns the thread and a summary for whoever asked.
   */
  mergeThread(projectId: string, threadId: string): { readonly thread: ThreadRecord; readonly into: string; readonly commits: number } {
    const project = this.store.get(projectId)
    const current = this.store.thread(projectId, threadId)
    if (current.worktree === undefined || current.branch === undefined) {
      throw new ProjectError('invalid', `thread ${threadId} works in the project's working directory directly; there is nothing to merge`)
    }
    if (this.isRunning(current.sessionId)) throw new ProjectError('conflict', `thread ${threadId} is still working; merge it after it reports`)
    const thread = this.checkpoint(projectId, threadId)
    const commits = git.ahead(project.cwd, current.branch)
    const into = git.currentBranch(project.cwd)
    if (commits > 0) {
      try {
        git.mergeBranch(project.cwd, current.branch, `Merge thread ${thread.id}: ${thread.title}`)
      } catch (error: unknown) {
        const detail = error instanceof git.GitError ? error.output : String(error)
        throw new ProjectError('conflict', `thread ${threadId} does not merge cleanly into ${into}. ${detail}\nAsk the thread to bring in the latest ${into} with project_sync, resolve the conflicts and report again; then merge.`)
      }
    }
    return { thread: this.store.setCommits(projectId, threadId, { mergedHead: thread.head }), into, commits }
  }

  /**
   * Bring the project's branch, or another thread's checkpointed work, into an isolated thread's worktree.
   * @param fromThreadId - another thread of the project; omitted for the project's own branch.
   * @returns the conflicting paths, empty when everything applied cleanly.
   */
  syncThread(projectId: string, threadId: string, fromThreadId?: string): { readonly from: string; readonly conflicts: string[] } {
    const project = this.store.get(projectId)
    const thread = this.checkpoint(projectId, threadId)
    if (thread.worktree === undefined) throw new ProjectError('invalid', 'this thread already works in the project\'s working directory')
    let ref: string
    if (fromThreadId === undefined) ref = git.head(project.cwd)
    else {
      const other = this.store.thread(projectId, fromThreadId)
      if (other.branch === undefined) throw new ProjectError('invalid', `thread ${fromThreadId} has no branch of its own`)
      ref = other.branch
    }
    const from = fromThreadId === undefined ? git.currentBranch(project.cwd) : `thread ${fromThreadId}`
    try {
      const conflicts = git.mergeInto(thread.worktree, ref, `Bring in ${from}`)
      if (conflicts.length === 0) this.store.setCommits(projectId, threadId, { head: git.head(thread.worktree) })
      return { from, conflicts }
    } catch (error: unknown) {
      throw new ProjectError('conflict', `could not bring in ${from}: ${error instanceof git.GitError ? error.output : String(error)}`)
    }
  }

  /** Before a project is deleted: stop its Sessions, keep every thread's work on its branch, drop the worktrees. */
  async retireProject(projectId: string): Promise<number> {
    const project = this.store.get(projectId)
    const stopped = this.stopProject(projectId)
    this.waiting.delete(projectId)
    const registry = this.ctx.workspaceRegistry
    // The project's Sessions are archived, so they leave the sidebar while dsh keeps their history.
    const sessions = [...(project.coordinatorSessionId === undefined ? [] : [project.coordinatorSessionId]), ...project.threads.map(thread => thread.sessionId)]
    for (const sessionId of sessions) {
      try {
        await registry.archiveSession(asSessionId(sessionId), { stopActivity: true })
      } catch (error: unknown) {
        this.ctx.logger.warn(`dsh-projects: session ${sessionId} was not archived: ${String(error)}`)
      }
    }
    for (const thread of project.threads) {
      if (thread.worktree === undefined) continue
      try { git.checkpoint(thread.worktree, `${thread.title} (${thread.id})`) } catch { /* the branch keeps what was committed */ }
      await this.dropWorkspace(thread.worktree)
      git.removeWorktree(project.cwd, thread.worktree)
      this.shown.delete(thread.sessionId)
    }
    // The Workspace of a directory this plugin created goes with the project; one the person pointed at stays theirs.
    if (this.store.ownsWorkspace(projectId)) await this.dropWorkspace(project.cwd)
    return stopped
  }

  private async dropWorkspace(path: string): Promise<void> {
    try {
      const registry = this.ctx.workspaceRegistry
      const workspace = await registry.resolveByPath(path)
      if (workspace !== undefined) await registry.delete(workspace.id)
    } catch (error: unknown) {
      this.ctx.logger.warn(`dsh-projects: workspace at ${path} was not removed: ${String(error)}`)
    }
  }

  /**
   * Keep the sidebar in step with the thread list: an isolated thread has a Workspace of its own while it is open,
   * and leaves the sidebar when it is resolved. Its worktree and history stay, so reopening brings it back.
   */
  private async reconcileSidebar(): Promise<void> {
    const registry = this.ctx.workspaceRegistry
    for (const project of this.store.list()) {
      for (const thread of project.threads) {
        if (thread.worktree === undefined) continue
        const visible = !thread.resolved
        if ((this.shown.get(thread.sessionId) ?? true) === visible) continue
        this.shown.set(thread.sessionId, visible)
        try {
          if (visible) {
            await registry.unarchiveSession(asSessionId(thread.sessionId))
            const workspace = await registry.resolveByPath(thread.worktree) ?? await registry.create(thread.worktree, `${project.name} · ${thread.title}`)
            await workspace.attachSession(asSessionId(thread.sessionId))
          } else {
            await registry.archiveSession(asSessionId(thread.sessionId), { stopActivity: true })
            await this.dropWorkspace(thread.worktree)
          }
        } catch (error: unknown) {
          this.ctx.logger.warn(`dsh-projects: sidebar entry of ${thread.id} was not updated: ${String(error)}`)
        }
      }
    }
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
    // Resolved threads found at startup were already taken out of the sidebar by an earlier run.
    for (const project of this.store.list()) {
      for (const thread of project.threads) if (thread.worktree !== undefined) this.shown.set(thread.sessionId, !thread.resolved)
    }
    this.ctx.effect(() => this.store.onChange(() => {
      this.reconciling = this.reconciling.then(() => this.reconcileSidebar()).catch(() => undefined)
    }), 'dsh-projects: sidebar sync')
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
    // The project conversation: what the person tells the coordinator, and what the coordinator says when a
    // turn of its ends. Text it writes between tool calls is working notes, so only the last of a turn is kept.
    this.ctx.on('session/event', (session, event) => {
      const role = this.store.roleOf(session.id)
      if (role?.role !== 'coordinator') return
      if (event.type === 'user/message') {
        if (event.data.source?.kind !== 'user') return
        const text = textOf(event.data.content)
        // A message sent from the project page is already in the conversation; one typed into the Session is not.
        const line = this.waiting.get(role.project.id) ?? []
        const known = this.settle(role.project.id, line.find(entry => entry.id !== '' && entry.id === (event.data as { id?: string }).id) ?? line.find(entry => entry.text === text.trim()))
        // The answer to a decision card already shows on the card.
        if (!known && !text.trimStart().startsWith('<system-reminder>') && !text.startsWith(DECISION_ANSWER_PREFIX)) this.store.chatAppend(role.project.id, { role: 'user', text })
      } else if (event.type === 'assistant/message') {
        const text = textOf(event.data.message.content)
        if (text.trim() !== '') this.saying.set(session.id, text)
      } else if (event.type === 'turn/end') {
        const text = this.saying.get(session.id)
        this.saying.delete(session.id)
        if (text !== undefined) this.store.chatAppend(role.project.id, { role: 'coordinator', text })
      }
    })
    this.ctx.on('agent/disposed', ({ agent }) => {
      this.reported.delete(agent.id)
      this.reminded.delete(agent.id)
      this.saying.delete(agent.id)
    })
  }
}

/** The text a message shows, without tool calls, images and reasoning. */
function textOf(content: readonly { readonly type: string; readonly text?: unknown }[] | string | undefined): string {
  if (typeof content === 'string') return content
  return (content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text as string).join('\n\n')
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
