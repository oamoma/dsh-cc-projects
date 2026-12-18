/**
 * Durable project state: projects, their coordinator and threads, shared memory and shared files.
 * Pure Node (no dsh imports), so it runs under `node --test` on its own.
 *
 * Layout under the root (default `$DSH_HOME/projects`):
 *   <projectId>/project.json   name, instructions, working directory, coordinator and thread records
 *   <projectId>/memory/        MEMORY.md index plus one markdown document per subject
 *   <projectId>/files/         files shared by every thread of the project
 */
import { randomBytes } from 'node:crypto'
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path'

export const THREAD_STATES = ['working', 'blocked', 'review_ready', 'done', 'failed'] as const
export type ThreadState = (typeof THREAD_STATES)[number]

export const CHECK_STATES = ['pending', 'in_progress', 'completed'] as const
export type CheckState = (typeof CHECK_STATES)[number]

export interface ChecklistItem {
  readonly content: string
  readonly status: CheckState
}

export interface ThreadReport {
  readonly at: number
  readonly state: ThreadState
  readonly summary: string
  /** Shared-folder paths the report delivered. */
  readonly files?: readonly string[]
}

/** A message someone sent into a thread, kept so the thread's own page can show the exchange. */
export interface ThreadNote {
  readonly at: number
  readonly from: 'user' | 'coordinator' | 'thread'
  /** For a message from another thread: its handle. */
  readonly fromThread?: string
  readonly text: string
}

export interface DecisionOption {
  readonly label: string
  /** What happens if the person picks it, in one sentence. */
  readonly consequence: string
}

/** A choice put in front of the person: one question, two to four options, one recommended. */
export interface Decision {
  /** Unique inside its project: d1, d2, ... */
  readonly id: string
  /** The thread that asked; absent when the coordinator asked. */
  readonly threadId?: string
  readonly question: string
  readonly options: readonly DecisionOption[]
  /** Index of the option the asker recommends. */
  readonly recommended: number
  readonly reason?: string
  readonly at: number
  /** Index of the option the person picked. */
  readonly answer?: number
  readonly answeredAt?: number
  /** The asker moved on without an answer, so the card no longer takes one. */
  readonly closed?: boolean
}

export interface ThreadRecord {
  /** Short handle the models and the UI use, unique inside its project: t1, t2, ... */
  readonly id: string
  /** The dsh Session that runs this thread. */
  readonly sessionId: string
  readonly title: string
  /** The task as it was handed to the thread. */
  readonly brief: string
  /** Who started it: the coordinator, or the person from the Projects panel. */
  readonly startedBy: 'coordinator' | 'user'
  readonly state: ThreadState
  readonly summary: string
  readonly checklist: readonly ChecklistItem[]
  readonly reports: readonly ThreadReport[]
  /** Messages sent into the thread after its brief, oldest first. */
  readonly notes?: readonly ThreadNote[]
  /** Resolved threads are hidden from the default list; any later report reopens them. */
  readonly resolved: boolean
  /** Shared-folder paths the latest report delivered. */
  readonly files?: readonly string[]
  /** With isolation: the thread's own working directory, a git worktree of the project's repository. */
  readonly worktree?: string
  /** With isolation: the branch checked out in the worktree. */
  readonly branch?: string
  /** With isolation: the commit the branch started from, its latest checkpoint, and the checkpoint last merged. */
  readonly base?: string
  readonly head?: string
  readonly mergedHead?: string
  /** Set aside until this time: the thread leaves the lists that ask for attention and returns when it passes. */
  readonly remindAt?: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ProjectRecord {
  readonly id: string
  readonly name: string
  /** Standing instructions every session of the project receives. */
  readonly instructions: string
  /** Working directory of the project's sessions. */
  readonly cwd: string
  readonly coordinatorSessionId?: string
  /** New threads get their own git worktree and branch instead of sharing the working directory. */
  readonly isolation?: boolean
  readonly threads: readonly ThreadRecord[]
  readonly nextThread: number
  /** Choices asked of the person, oldest first. */
  readonly decisions?: readonly Decision[]
  readonly nextDecision?: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface FileEntry {
  readonly path: string
  readonly size: number
  readonly updatedAt: number
}

export type SessionRole =
  | { readonly role: 'coordinator'; readonly project: ProjectRecord }
  | { readonly role: 'thread'; readonly project: ProjectRecord; readonly thread: ThreadRecord }

export class ProjectError extends Error {
  readonly code: 'not_found' | 'invalid' | 'conflict'
  constructor(code: ProjectError['code'], message: string) {
    super(message)
    this.name = 'ProjectError'
    this.code = code
  }
}

const MEMORY_INDEX = 'MEMORY.md'
const MAX_REPORTS = 20
const MAX_NOTES = 50
const MAX_DECISIONS = 50
const NOTE_TEXT_LIMIT = 8 * 1024
/** A memory document stays small enough to read whole; files are only bounded by the upload route. */
export const MAX_MEMORY_BYTES = 64 * 1024
export const MAX_SHARED_FILE_BYTES = 50 * 1024 * 1024
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

function slug(name: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return base === '' ? 'project' : base
}

/**
 * Resolve a project-relative path, refusing anything that leaves `base`.
 * @param base - absolute directory the path must stay under.
 * @param relative - path as a model or the browser wrote it, with `/` or `\` separators.
 * @returns the absolute path and its normalized `/`-separated relative form.
 */
export function safeJoin(base: string, relative: string): { readonly absolute: string; readonly relative: string } {
  if (typeof relative !== 'string' || relative.includes('\0')) throw new ProjectError('invalid', 'path must be text')
  const normalized = posix.normalize(relative.replaceAll('\\', '/').replace(/^\/+/, ''))
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new ProjectError('invalid', `path "${relative}" is outside the project folder`)
  }
  const absolute = resolve(base, normalized)
  if (absolute !== base && !absolute.startsWith(base + sep)) {
    throw new ProjectError('invalid', `path "${relative}" is outside the project folder`)
  }
  return { absolute, relative: normalized }
}

function writeAtomic(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temporary, data)
  renameSync(temporary, path)
}

function listTree(base: string): FileEntry[] {
  const out: FileEntry[] = []
  const walk = (directory: string, prefix: string): void => {
    let names: string[]
    try { names = readdirSync(directory) } catch { return }
    for (const name of names.sort()) {
      if (name.endsWith('.tmp')) continue
      const absolute = join(directory, name)
      const stats = statSync(absolute, { throwIfNoEntry: false })
      if (stats === undefined) continue
      const path = prefix === '' ? name : `${prefix}/${name}`
      if (stats.isDirectory()) walk(absolute, path)
      else if (stats.isFile()) out.push({ path, size: stats.size, updatedAt: Math.round(stats.mtimeMs) })
    }
  }
  walk(base, '')
  return out
}

/** One line of the project conversation: what the person, the coordinator and the threads said to each other. */
export interface ChatEntry {
  /** Position in the conversation, from 1. */
  readonly seq: number
  readonly at: number
  readonly role: 'user' | 'coordinator' | 'thread'
  readonly text: string
  /** For a thread's line: which thread, and for a report the state it reported and the files it delivered. */
  readonly threadId?: string
  readonly threadTitle?: string
  readonly state?: ThreadState
  readonly files?: readonly string[]
  /** `started` marks where a thread began; `decision` is a choice asked of the person, named by `decisionId`; `routed` is what the coordinator passed on to a thread. */
  readonly kind?: 'started' | 'decision' | 'routed'
  readonly decisionId?: string
}

/** Longest text kept for one line of the conversation. */
const CHAT_TEXT_LIMIT = 32 * 1024

export class ProjectStore {
  readonly root: string
  private readonly chats = new Map<string, ChatEntry[]>()
  private readonly projects = new Map<string, ProjectRecord>()
  private readonly bySession = new Map<string, { projectId: string; threadId?: string }>()
  private readonly listeners = new Set<() => void>()
  private revisionCounter = 0

  /**
   * @param root - directory holding one folder per project; created on first write.
   */
  constructor(root: string) {
    this.root = resolve(root)
    this.load()
  }

  /** Changes on every mutation, so the browser can skip unchanged snapshots. */
  get revision(): number { return this.revisionCounter }

  /**
   * Observe every mutation of project state, memory and files.
   * @param listener - called after the change is on disk.
   * @returns disposer.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private touch(): void {
    this.revisionCounter += 1
    for (const listener of this.listeners) listener()
  }

  private load(): void {
    let names: string[]
    try { names = readdirSync(this.root) } catch { return }
    for (const name of names) {
      if (!ID_PATTERN.test(name)) continue
      let parsed: ProjectRecord
      try {
        parsed = JSON.parse(readFileSync(join(this.root, name, 'project.json'), 'utf8')) as ProjectRecord
      } catch { continue }
      if (parsed.id !== name || !Array.isArray(parsed.threads)) continue
      this.index(parsed)
    }
  }

  private index(project: ProjectRecord): void {
    const previous = this.projects.get(project.id)
    if (previous !== undefined) this.unindex(previous)
    this.projects.set(project.id, project)
    if (project.coordinatorSessionId !== undefined) {
      this.bySession.set(project.coordinatorSessionId, { projectId: project.id })
    }
    for (const thread of project.threads) this.bySession.set(thread.sessionId, { projectId: project.id, threadId: thread.id })
  }

  private unindex(project: ProjectRecord): void {
    if (project.coordinatorSessionId !== undefined) this.bySession.delete(project.coordinatorSessionId)
    for (const thread of project.threads) this.bySession.delete(thread.sessionId)
  }

  private save(project: ProjectRecord): ProjectRecord {
    const saved = { ...project, updatedAt: Date.now() }
    writeAtomic(join(this.root, project.id, 'project.json'), `${JSON.stringify(saved, null, 2)}\n`)
    this.index(saved)
    this.touch()
    return saved
  }

  projectDir(id: string): string { return join(this.root, id) }
  memoryDir(id: string): string { return join(this.root, id, 'memory') }
  filesDir(id: string): string { return join(this.root, id, 'files') }
  /** Where the worktrees of isolated threads live, one folder per thread. */
  private chatFile(id: string): string { return join(this.root, id, 'chat.jsonl') }

  private chat(projectId: string): ChatEntry[] {
    this.get(projectId)
    let entries = this.chats.get(projectId)
    if (entries !== undefined) return entries
    entries = []
    let raw = ''
    try { raw = readFileSync(this.chatFile(projectId), 'utf8') } catch { /* no conversation yet */ }
    for (const line of raw.split('\n')) {
      if (line === '') continue
      // A line cut short by a crash is skipped; the rest of the conversation still reads.
      try { entries.push({ ...JSON.parse(line) as ChatEntry, seq: entries.length + 1 }) } catch { /* torn line */ }
    }
    this.chats.set(projectId, entries)
    return entries
  }

  /**
   * Add a line to the project conversation.
   * @param entry - who said it and what; empty text is ignored.
   * @returns the stored line, or undefined when there was nothing to store.
   */
  chatAppend(projectId: string, entry: Omit<ChatEntry, 'seq' | 'at'>): ChatEntry | undefined {
    const text = entry.text.trim()
    if (text === '') return undefined
    const entries = this.chat(projectId)
    const stored: ChatEntry = { ...entry, text: text.length > CHAT_TEXT_LIMIT ? `${text.slice(0, CHAT_TEXT_LIMIT)}…` : text, seq: entries.length + 1, at: Date.now() }
    mkdirSync(this.projectDir(projectId), { recursive: true })
    const { seq: _seq, ...line } = stored
    appendFileSync(this.chatFile(projectId), `${JSON.stringify(line)}\n`)
    entries.push(stored)
    this.touch()
    return stored
  }

  /**
   * Read the project conversation.
   * @param after - return only lines after this position.
   * @param limit - at most this many, the newest ones.
   */
  chatList(projectId: string, after = 0, limit = 200): { entries: ChatEntry[]; total: number } {
    const entries = this.chat(projectId)
    const from = Math.max(after, entries.length - limit, 0)
    return { entries: entries.slice(from), total: entries.length }
  }

  threadsDir(id: string): string { return join(this.root, id, 'threads') }
  /** Whether the project's working directory is the one created for it inside the project folder. */
  ownsWorkspace(id: string): boolean { return this.get(id).cwd === join(this.root, id, 'workspace') }

  list(): ProjectRecord[] {
    return [...this.projects.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  get(id: string): ProjectRecord {
    const project = this.projects.get(id)
    if (project === undefined) throw new ProjectError('not_found', `project "${id}" does not exist`)
    return project
  }

  /**
   * Create a project with its memory index and shared folder.
   * @param input - name is required; the working directory defaults to `<project>/workspace`.
   * @returns the stored project.
   */
  create(input: { name: string; instructions?: string; cwd?: string }): ProjectRecord {
    const name = input.name.trim()
    if (name === '') throw new ProjectError('invalid', 'a project needs a name')
    const base = slug(name)
    let id = base
    // A deleted project can leave its folder behind with work in it; a new project never moves into one.
    for (let n = 2; this.projects.has(id) || statSync(join(this.root, id), { throwIfNoEntry: false }) !== undefined; n += 1) id = `${base}-${n}`
    const cwd = input.cwd?.trim()
    if (cwd !== undefined && cwd !== '') {
      const stats = statSync(cwd, { throwIfNoEntry: false })
      if (stats === undefined || !stats.isDirectory()) {
        throw new ProjectError('invalid', `working directory "${cwd}" is not an existing folder`)
      }
    }
    const workspace = cwd === undefined || cwd === '' ? join(this.root, id, 'workspace') : resolve(cwd)
    mkdirSync(workspace, { recursive: true })
    mkdirSync(this.filesDir(id), { recursive: true })
    mkdirSync(this.memoryDir(id), { recursive: true })
    writeAtomic(join(this.memoryDir(id), MEMORY_INDEX), '')
    const now = Date.now()
    return this.save({
      id, name, instructions: input.instructions?.trim() ?? '', cwd: workspace,
      threads: [], nextThread: 1, createdAt: now, updatedAt: now,
    })
  }

  update(id: string, patch: { name?: string; instructions?: string; isolation?: boolean }): ProjectRecord {
    const project = this.get(id)
    const name = patch.name === undefined ? project.name : patch.name.trim()
    if (name === '') throw new ProjectError('invalid', 'a project needs a name')
    return this.save({
      ...project, name,
      instructions: patch.instructions === undefined ? project.instructions : patch.instructions.trim(),
      isolation: patch.isolation ?? project.isolation,
    })
  }

  /** Forget a project and delete its memory and shared files. Its dsh Sessions and working directory stay. */
  remove(id: string): void {
    const project = this.get(id)
    this.unindex(project)
    this.projects.delete(id)
    rmSync(join(this.root, id, 'project.json'), { force: true })
    rmSync(this.memoryDir(id), { recursive: true, force: true })
    rmSync(this.filesDir(id), { recursive: true, force: true })
    rmSync(this.threadsDir(id), { recursive: true, force: true })
    rmSync(this.chatFile(id), { force: true })
    this.chats.delete(id)
    // The default working directory lives inside the project folder; keep whatever work it holds.
    try { rmdirSync(this.projectDir(id)) } catch { /* not empty: the workspace is still there */ }
    this.touch()
  }

  setCoordinator(id: string, sessionId: string): ProjectRecord {
    return this.save({ ...this.get(id), coordinatorSessionId: sessionId })
  }

  /** Which project a dsh Session belongs to and in which role, if any. */
  roleOf(sessionId: string): SessionRole | undefined {
    const entry = this.bySession.get(sessionId)
    if (entry === undefined) return undefined
    const project = this.projects.get(entry.projectId)
    if (project === undefined) return undefined
    if (entry.threadId === undefined) return { role: 'coordinator', project }
    const thread = project.threads.find(candidate => candidate.id === entry.threadId)
    return thread === undefined ? undefined : { role: 'thread', project, thread }
  }

  thread(projectId: string, threadId: string): ThreadRecord {
    const thread = this.get(projectId).threads.find(candidate => candidate.id === threadId)
    if (thread === undefined) throw new ProjectError('not_found', `thread "${threadId}" does not exist in project "${projectId}"`)
    return thread
  }

  /** Take the next thread handle now, for work that must name the thread before its Session exists. */
  reserveThread(projectId: string): string {
    const project = this.get(projectId)
    this.save({ ...project, nextThread: project.nextThread + 1 })
    return `t${project.nextThread}`
  }

  addThread(projectId: string, input: {
    id?: string
    sessionId: string; title: string; brief: string; startedBy: ThreadRecord['startedBy']
    worktree?: string; branch?: string; base?: string
  }): ThreadRecord {
    const project = this.get(projectId)
    const now = Date.now()
    const thread: ThreadRecord = {
      id: input.id ?? `t${project.nextThread}`, sessionId: input.sessionId, title: input.title.trim() || `Thread ${project.nextThread}`,
      brief: input.brief, startedBy: input.startedBy, state: 'working', summary: '', checklist: [], reports: [],
      resolved: false, createdAt: now, updatedAt: now,
      ...(input.worktree === undefined ? {} : { worktree: input.worktree, branch: input.branch, base: input.base, head: input.base }),
    }
    this.save({ ...project, threads: [...project.threads, thread], nextThread: input.id === undefined ? project.nextThread + 1 : project.nextThread })
    return thread
  }

  private patchThread(projectId: string, threadId: string, change: (thread: ThreadRecord) => ThreadRecord): ThreadRecord {
    const project = this.get(projectId)
    const current = this.thread(projectId, threadId)
    const next = { ...change(current), updatedAt: Date.now() }
    this.save({ ...project, threads: project.threads.map(thread => thread.id === threadId ? next : thread) })
    return next
  }

  /** Record what a thread said about its own state; a report reopens a resolved thread. */
  report(projectId: string, threadId: string, report: { state: ThreadState; summary: string; files?: readonly string[] }): ThreadRecord {
    const summary = report.summary.trim()
    const files = [...new Set((report.files ?? []).map((path) => {
      const target = safeJoin(this.filesDir(projectId), path)
      if (statSync(target.absolute, { throwIfNoEntry: false })?.isFile() !== true) {
        throw new ProjectError('not_found', `"${path}" is not in the shared folder; copy it there with project_file_save first`)
      }
      return target.relative
    }))]
    return this.patchThread(projectId, threadId, thread => ({
      ...thread, state: report.state, summary, files, resolved: false, remindAt: undefined,
      reports: [...thread.reports, { at: Date.now(), state: report.state, summary, ...(files.length > 0 ? { files } : {}) }].slice(-MAX_REPORTS),
    }))
  }

  /** Keep a message that was sent into a thread. */
  addNote(projectId: string, threadId: string, note: Omit<ThreadNote, 'at'>): ThreadRecord {
    const text = note.text.trim()
    return this.patchThread(projectId, threadId, thread => ({
      ...thread,
      notes: [...(thread.notes ?? []), { ...note, text: text.length > NOTE_TEXT_LIMIT ? `${text.slice(0, NOTE_TEXT_LIMIT)}…` : text, at: Date.now() }].slice(-MAX_NOTES),
    }))
  }

  /**
   * Record a choice for the person to make.
   * @param input - the question, two to four options and the index of the recommended one.
   * @returns the stored decision.
   */
  addDecision(projectId: string, input: { threadId?: string; question: string; options: readonly DecisionOption[]; recommended: number; reason?: string }): Decision {
    const project = this.get(projectId)
    const question = input.question.trim()
    if (question === '') throw new ProjectError('invalid', 'a decision needs a question')
    const options = input.options.map(option => ({ label: String(option.label ?? '').trim(), consequence: String(option.consequence ?? '').trim() }))
    if (options.length < 2 || options.length > 4) throw new ProjectError('invalid', 'a decision needs two to four options')
    if (options.some(option => option.label === '')) throw new ProjectError('invalid', 'every option needs a label')
    if (!Number.isInteger(input.recommended) || input.recommended < 0 || input.recommended >= options.length) {
      throw new ProjectError('invalid', `"recommended" must be the index of an option, from 0 to ${options.length - 1}`)
    }
    if (input.threadId !== undefined) this.thread(projectId, input.threadId)
    const number = project.nextDecision ?? 1
    const reason = input.reason?.trim()
    const decision: Decision = {
      id: `d${number}`, question, options, recommended: input.recommended, at: Date.now(),
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      ...(reason === undefined || reason === '' ? {} : { reason }),
    }
    // A new question from the same asker replaces its earlier unanswered one.
    const earlier = (project.decisions ?? []).map(known => known.threadId === decision.threadId && known.answer === undefined && known.closed !== true ? { ...known, closed: true } : known)
    this.save({ ...this.get(projectId), decisions: [...earlier, decision].slice(-MAX_DECISIONS), nextDecision: number + 1 })
    return decision
  }

  decision(projectId: string, decisionId: string): Decision {
    const decision = (this.get(projectId).decisions ?? []).find(candidate => candidate.id === decisionId)
    if (decision === undefined) throw new ProjectError('not_found', `decision "${decisionId}" does not exist in project "${projectId}"`)
    return decision
  }

  /** Record the option the person picked. A decision is answered once. */
  answerDecision(projectId: string, decisionId: string, answer: number): Decision {
    const project = this.get(projectId)
    const current = this.decision(projectId, decisionId)
    if (current.answer !== undefined) throw new ProjectError('conflict', `decision ${decisionId} was already answered`)
    if (current.closed === true) throw new ProjectError('conflict', `decision ${decisionId} is no longer open`)
    if (!Number.isInteger(answer) || answer < 0 || answer >= current.options.length) {
      throw new ProjectError('invalid', `"choice" must be the index of an option, from 0 to ${current.options.length - 1}`)
    }
    const next = { ...current, answer, answeredAt: Date.now() }
    this.save({ ...project, decisions: (project.decisions ?? []).map(decision => decision.id === decisionId ? next : decision) })
    return next
  }

  /** Close the unanswered decisions of one asker, which moved on without them. */
  closeDecisions(projectId: string, threadId: string | undefined): void {
    const project = this.get(projectId)
    const open = (project.decisions ?? []).some(decision => decision.threadId === threadId && decision.answer === undefined && decision.closed !== true)
    if (!open) return
    this.save({ ...project, decisions: (project.decisions ?? []).map(decision => decision.threadId === threadId && decision.answer === undefined ? { ...decision, closed: true } : decision) })
  }

  /**
   * Set a thread aside until a time, or cancel that.
   * @param remindAt - epoch milliseconds in the future, or undefined to cancel.
   */
  setReminder(projectId: string, threadId: string, remindAt: number | undefined): ThreadRecord {
    if (remindAt !== undefined && !(Number.isFinite(remindAt) && remindAt > Date.now())) {
      throw new ProjectError('invalid', 'a reminder must be in the future')
    }
    return this.patchThread(projectId, threadId, thread => ({ ...thread, remindAt }))
  }

  setState(projectId: string, threadId: string, state: ThreadState): ThreadRecord {
    return this.patchThread(projectId, threadId, thread => thread.state === state ? thread : { ...thread, state })
  }

  setChecklist(projectId: string, threadId: string, checklist: readonly ChecklistItem[]): ThreadRecord {
    return this.patchThread(projectId, threadId, thread => ({ ...thread, checklist: checklist.map(item => ({ content: item.content, status: item.status })) }))
  }

  /** Record a thread's latest checkpoint, and the checkpoint that was merged when one was. */
  setCommits(projectId: string, threadId: string, commits: { head?: string; mergedHead?: string }): ThreadRecord {
    return this.patchThread(projectId, threadId, thread => ({
      ...thread, head: commits.head ?? thread.head, mergedHead: commits.mergedHead ?? thread.mergedHead,
    }))
  }

  setResolved(projectId: string, threadId: string, resolved: boolean): ThreadRecord {
    return this.patchThread(projectId, threadId, thread => ({ ...thread, resolved }))
  }

  renameThread(projectId: string, threadId: string, title: string): ThreadRecord {
    const trimmed = title.trim()
    if (trimmed === '') throw new ProjectError('invalid', 'a thread needs a title')
    return this.patchThread(projectId, threadId, thread => ({ ...thread, title: trimmed }))
  }

  // ----- shared memory -----

  memoryList(projectId: string): FileEntry[] {
    this.get(projectId)
    return listTree(this.memoryDir(projectId))
  }

  memoryIndex(projectId: string): string {
    try { return readFileSync(join(this.memoryDir(projectId), MEMORY_INDEX), 'utf8') } catch { return '' }
  }

  memoryRead(projectId: string, path: string): string {
    this.get(projectId)
    const target = safeJoin(this.memoryDir(projectId), path)
    try { return readFileSync(target.absolute, 'utf8') } catch {
      throw new ProjectError('not_found', `memory document "${target.relative}" does not exist`)
    }
  }

  /**
   * Write one memory document. A new document other than the index gets a pointer line in MEMORY.md
   * unless the index already names it.
   * @returns the normalized path and the document's size in bytes.
   */
  memoryWrite(projectId: string, path: string, content: string, mode: 'replace' | 'append' = 'replace'): { path: string; bytes: number } {
    this.get(projectId)
    const target = safeJoin(this.memoryDir(projectId), path)
    if (!target.relative.endsWith('.md')) throw new ProjectError('invalid', 'memory documents are markdown files ending in .md')
    let existing: string | undefined
    try { existing = readFileSync(target.absolute, 'utf8') } catch { existing = undefined }
    const next = mode === 'append' && existing !== undefined && existing !== ''
      ? `${existing.replace(/\n*$/, '\n')}${content}`
      : content
    const bytes = Buffer.byteLength(next)
    if (bytes > MAX_MEMORY_BYTES) {
      throw new ProjectError('invalid', `memory document would be ${bytes} bytes; keep one under ${MAX_MEMORY_BYTES} and split by subject`)
    }
    writeAtomic(target.absolute, next)
    if (existing === undefined && target.relative !== MEMORY_INDEX) {
      const index = this.memoryIndex(projectId)
      if (!index.includes(target.relative)) {
        const firstLine = next.split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(line => line !== '' && line !== '---') ?? ''
        const pointer = `- [${target.relative}](${target.relative})${firstLine === '' ? '' : `: ${firstLine.slice(0, 80)}`}`
        writeAtomic(join(this.memoryDir(projectId), MEMORY_INDEX), `${index.replace(/\n*$/, index === '' ? '' : '\n')}${pointer}\n`)
      }
    }
    this.touch()
    return { path: target.relative, bytes }
  }

  memoryDelete(projectId: string, path: string): void {
    this.get(projectId)
    const target = safeJoin(this.memoryDir(projectId), path)
    if (target.relative === MEMORY_INDEX) throw new ProjectError('invalid', 'the memory index cannot be deleted; write it instead')
    rmSync(target.absolute, { force: true })
    this.touch()
  }

  // ----- shared files -----

  filesList(projectId: string): FileEntry[] {
    this.get(projectId)
    return listTree(this.filesDir(projectId))
  }

  fileRead(projectId: string, path: string): Buffer {
    this.get(projectId)
    const target = safeJoin(this.filesDir(projectId), path)
    try { return readFileSync(target.absolute) } catch {
      throw new ProjectError('not_found', `shared file "${target.relative}" does not exist`)
    }
  }

  fileWrite(projectId: string, path: string, data: Uint8Array | string): { path: string; bytes: number } {
    this.get(projectId)
    const target = safeJoin(this.filesDir(projectId), path)
    writeAtomic(target.absolute, data)
    this.touch()
    return { path: target.relative, bytes: typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength }
  }

  /**
   * Copy a file from a working directory into the shared folder.
   * @param source - path of an existing file, absolute or relative to the working directory; it must resolve inside it.
   * @param as - destination path inside the shared folder; defaults to the source's file name.
   * @param from - the working directory to copy from: an isolated thread's worktree. Defaults to the project's.
   * @returns the shared path and size.
   */
  fileImport(projectId: string, source: string, as?: string, from?: string): { path: string; bytes: number } {
    const project = this.get(projectId)
    const cwd = from ?? project.cwd
    const absolute = isAbsolute(source) ? source : resolve(cwd, source)
    let real: string
    let root: string
    try {
      real = realpathSync(absolute)
      root = realpathSync(cwd)
    } catch {
      throw new ProjectError('not_found', `file "${source}" does not exist`)
    }
    if (real !== root && !real.startsWith(root + sep)) {
      throw new ProjectError('invalid', `"${source}" is outside the working directory ${cwd}; copy it there first`)
    }
    const stats = statSync(real)
    if (!stats.isFile()) throw new ProjectError('invalid', `"${source}" is not a file`)
    if (stats.size > MAX_SHARED_FILE_BYTES) throw new ProjectError('invalid', `"${source}" is ${stats.size} bytes; a shared file is at most ${MAX_SHARED_FILE_BYTES}`)
    const target = safeJoin(this.filesDir(projectId), as === undefined || as.trim() === '' ? basename(real) : as)
    mkdirSync(dirname(target.absolute), { recursive: true })
    copyFileSync(real, target.absolute)
    this.touch()
    return { path: target.relative, bytes: stats.size }
  }

  fileDelete(projectId: string, path: string): void {
    this.get(projectId)
    const target = safeJoin(this.filesDir(projectId), path)
    rmSync(target.absolute, { force: true })
    this.touch()
  }
}
