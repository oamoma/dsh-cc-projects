/**
 * The Projects panel's HTTP API. Fetch-style and free of dsh imports: the plugin entry mounts `handle`
 * on the Host web server behind its authentication, and tests call it directly.
 */
import { canIsolate, initRepository } from './git.ts'
import { MAX_SHARED_FILE_BYTES, ProjectError, type Decision, type ProjectRecord, type ProjectStore, type ThreadRecord } from './store.ts'

export const API_PREFIX = '/dsh-projects/api'
/** Mutations must carry this header: a cross-site page cannot set it without a preflight the Host never grants. */
export const INTENT_HEADER = 'x-dsh-projects'
export const MAX_UPLOAD_BYTES = MAX_SHARED_FILE_BYTES
/** A thread that is neither running nor reported for this long is shown as stopped. */
const STOPPED_AFTER_MS = 5000
const MAX_REMIND_DAYS = 30

/** The session operations the API needs; the runtime implements them, tests fake them. */
export interface SessionActivity {
  readonly running: boolean
  /** What a running session is waiting on the person for, if anything. */
  readonly waiting: 'approval' | 'question' | 'other' | null
}

export interface ApiRuntime {
  activity(sessionId: string): Promise<SessionActivity>
  ensureCoordinator(projectId: string, title?: string): Promise<string>
  startThread(projectId: string, input: { title: string; brief: string }, sender: { kind: 'user' }): Promise<ThreadRecord>
  renameThread(projectId: string, threadId: string, title: string): Promise<ThreadRecord>
  stopSession(sessionId: string): boolean
  retireProject(projectId: string): Promise<number>
  mergeThread(projectId: string, threadId: string): { readonly thread: ThreadRecord; readonly into: string; readonly commits: number }
  messageThread(projectId: string, threadId: string, text: string, sender: { kind: 'user' }): Promise<string>
  messageCoordinator(projectId: string, text: string, sender: { kind: 'user' }, prefix?: string, title?: string): Promise<{ messageId: string; sessionId: string }>
  answerDecision(projectId: string, decisionId: string, choice: number): Promise<Decision>
  /** The person's messages the coordinator has not started on yet, oldest first. */
  queued(projectId: string): readonly { readonly text: string; readonly at: number }[]
}

/** The panel polls every two seconds; asking git that often for a fact that rarely changes is wasteful. */
const isolatableCache = new Map<string, { at: number; value: boolean }>()
function isolatable(cwd: string): boolean {
  const cached = isolatableCache.get(cwd)
  if (cached !== undefined && Date.now() - cached.at < 30_000) return cached.value
  const value = canIsolate(cwd)
  isolatableCache.set(cwd, { at: Date.now(), value })
  return value
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

const failure = (status: number, code: string, message: string): Response => json(status, { error: { code, message } })

async function projectView(store: ProjectStore, runtime: ApiRuntime, project: ProjectRecord) {
  const now = Date.now()
  return {
    id: project.id,
    name: project.name,
    instructions: project.instructions,
    cwd: project.cwd,
    sharedDir: store.filesDir(project.id),
    isolation: project.isolation === true,
    canIsolate: isolatable(project.cwd),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    chat: store.chatList(project.id, 0, 0).total,
    decisions: project.decisions ?? [],
    queued: runtime.queued(project.id),
    coordinator: project.coordinatorSessionId === undefined
      ? null
      : { sessionId: project.coordinatorSessionId, ...await runtime.activity(project.coordinatorSessionId) },
    threads: await Promise.all(project.threads.map(async (thread) => {
      const activity = await runtime.activity(thread.sessionId)
      // `working` is a claim only a running session can back; one that went quiet without reporting has stopped.
      const stopped = thread.state === 'working' && !activity.running && now - thread.updatedAt > STOPPED_AFTER_MS
      return {
        ...thread, ...activity, state: stopped ? 'stopped' as const : thread.state, snoozed: thread.remindAt !== undefined && thread.remindAt > now,
        // Work on the thread's branch that the project's branch does not have yet.
        unmerged: thread.branch !== undefined && thread.head !== thread.base && thread.head !== thread.mergedHead,
        merged: thread.branch !== undefined && thread.head !== thread.base && thread.head === thread.mergedHead,
      }
    })),
  }
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text()
  if (raw.trim() === '') return {}
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new ProjectError('invalid', 'request body must be JSON') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new ProjectError('invalid', 'request body must be a JSON object')
  return parsed as Record<string, unknown>
}

function stringField(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new ProjectError('invalid', `"${key}" must be text`)
  return value
}

function requiredPath(url: URL): string {
  const path = url.searchParams.get('path')
  if (path === null || path === '') throw new ProjectError('invalid', 'the "path" query parameter is required')
  return path
}

/**
 * Answer one API request.
 * @param request - request whose URL path starts with {@link API_PREFIX}; the caller has already authenticated it.
 * @param store - durable project state.
 * @param runtime - session operations.
 * @returns the JSON or file response; failures carry `{ error: { code, message } }`.
 */
export async function handle(request: Request, store: ProjectStore, runtime: ApiRuntime): Promise<Response> {
  const url = new URL(request.url)
  const method = request.method.toUpperCase()
  const parts = url.pathname.slice(API_PREFIX.length).split('/').filter(part => part !== '').map(decodeURIComponent)
  if (method !== 'GET' && method !== 'HEAD' && request.headers.get(INTENT_HEADER) !== '1') {
    return failure(403, 'forbidden', `mutations require the ${INTENT_HEADER} header`)
  }
  try {
    if (parts.length === 1 && parts[0] === 'state' && method === 'GET') {
      const known = url.searchParams.get('revision')
      // Activity lives outside the store, so it is part of the revision too.
      const projects = await Promise.all(store.list().map(project => projectView(store, runtime, project)))
      const mark = (entry: SessionActivity, state = ''): string => `${entry.running ? 'r' : ''}${entry.waiting ?? ''}${state}`
      const live = projects.flatMap(project => [
        `q${project.queued.length}`,
        ...(project.coordinator === null ? [] : [mark(project.coordinator)]),
        ...project.threads.map(thread => mark(thread, `${thread.state}${thread.snoozed ? 'z' : ''}`)),
      ]).join(',')
      const revision = `${store.revision}:${live}`
      if (known === revision) return json(200, { revision, unchanged: true })
      return json(200, { revision, projects })
    }
    if (parts[0] !== 'projects') return failure(404, 'not_found', 'unknown endpoint')
    if (parts.length === 1) {
      if (method !== 'POST') return failure(405, 'method_not_allowed', 'use POST')
      const input = await body(request)
      const name = stringField(input, 'name')
      if (name === undefined) throw new ProjectError('invalid', 'a project needs a name')
      let project = store.create({ name, cwd: stringField(input, 'cwd'), instructions: stringField(input, 'instructions') })
      // A folder made for the project becomes a repository, so each thread can work on a branch of its own.
      // A folder the person pointed at is isolated only when it already is a repository with a commit.
      if (store.ownsWorkspace(project.id) && !canIsolate(project.cwd)) {
        try { initRepository(project.cwd) } catch { /* no git on this machine: threads share the folder */ }
      }
      if (canIsolate(project.cwd)) project = store.update(project.id, { isolation: true })
      return json(201, { project: await projectView(store, runtime, project) })
    }
    const projectId = parts[1]!
    const section = parts[2]
    if (section === undefined) {
      if (method === 'DELETE') {
        // A deleted project's sessions lose their role and tools, so work in flight is stopped first.
        const stopped = await runtime.retireProject(projectId)
        store.remove(projectId)
        return json(200, { deleted: true, stopped })
      }
      if (method !== 'POST') return failure(405, 'method_not_allowed', 'use POST or DELETE')
      const input = await body(request)
      if (input.isolation !== undefined && typeof input.isolation !== 'boolean') throw new ProjectError('invalid', '"isolation" must be true or false')
      if (input.isolation === true && !canIsolate(store.get(projectId).cwd)) {
        throw new ProjectError('invalid', 'threads can only be isolated when the working directory is the top of a git repository with at least one commit')
      }
      const project = store.update(projectId, { name: stringField(input, 'name'), instructions: stringField(input, 'instructions'), isolation: input.isolation })
      return json(200, { project: await projectView(store, runtime, project) })
    }
    if (section === 'coordinator' && method === 'POST') {
      const input = await body(request)
      const message = stringField(input, 'message')
      // The browser names the coordinator's session in the person's language the first time it is needed.
      const title = stringField(input, 'title')
      if (message !== undefined && message.trim() !== '') {
        const sent = await runtime.messageCoordinator(projectId, message, { kind: 'user' }, '', title)
        return json(200, { sessionId: sent.sessionId, messageId: sent.messageId })
      }
      return json(200, { sessionId: await runtime.ensureCoordinator(projectId, title) })
    }
    if (section === 'chat' && method === 'GET') {
      const after = Number(new URL(request.url).searchParams.get('after') ?? '0')
      return json(200, store.chatList(projectId, Number.isSafeInteger(after) && after > 0 ? after : 0))
    }
    if (section === 'decisions' && parts[3] !== undefined && method === 'POST') {
      const choice = (await body(request)).choice
      if (typeof choice !== 'number') throw new ProjectError('invalid', '"choice" must be the index of an option')
      return json(200, { decision: await runtime.answerDecision(projectId, parts[3], choice) })
    }
    if (section === 'threads') {
      const threadId = parts[3]
      if (method !== 'POST') return failure(405, 'method_not_allowed', 'use POST')
      const input = await body(request)
      if (threadId === undefined) {
        const thread = await runtime.startThread(projectId, {
          title: stringField(input, 'title') ?? '', brief: stringField(input, 'brief') ?? '',
        }, { kind: 'user' })
        return json(201, { thread })
      }
      const title = stringField(input, 'title')
      if (input.stop === true) runtime.stopSession(store.thread(projectId, threadId).sessionId)
      let conflict: string | undefined
      if (input.merge === true) {
        try {
          runtime.mergeThread(projectId, threadId)
        } catch (error: unknown) {
          if (!(error instanceof ProjectError) || error.code !== 'conflict' || !/does not merge cleanly/.test(error.message)) throw error
          // Nothing was merged. The thread is the one who can resolve it, so it is asked to, and the person is told.
          conflict = error.message
          await runtime.messageThread(projectId, threadId, `Your branch could not be merged. ${error.message.replace(/^thread \S+ /, 'It ')}`.replace('Ask the thread to bring', 'Bring').replace('; then merge.', '.'), { kind: 'user' })
        }
      }
      if (title !== undefined) await runtime.renameThread(projectId, threadId, title)
      if (typeof input.resolved === 'boolean') store.setResolved(projectId, threadId, input.resolved)
      if (input.remindDays !== undefined) {
        const days = input.remindDays
        if (typeof days !== 'number' || !Number.isFinite(days) || days < 0 || days > MAX_REMIND_DAYS) {
          throw new ProjectError('invalid', `"remindDays" must be a number from 0 to ${MAX_REMIND_DAYS}; 0 cancels the reminder`)
        }
        store.setReminder(projectId, threadId, days === 0 ? undefined : Date.now() + days * 86_400_000)
      }
      const message = stringField(input, 'message')
      if (message !== undefined && message.trim() !== '') await runtime.messageThread(projectId, threadId, message, { kind: 'user' })
      return json(200, { thread: store.thread(projectId, threadId), ...(conflict === undefined ? {} : { conflict }) })
    }
    if (section === 'memory') {
      if (parts[3] === undefined && method === 'GET') return json(200, { documents: store.memoryList(projectId) })
      if (parts[3] !== 'doc') return failure(404, 'not_found', 'unknown endpoint')
      const path = requiredPath(url)
      if (method === 'GET') return json(200, { path, content: store.memoryRead(projectId, path) })
      if (method === 'PUT') {
        const content = stringField(await body(request), 'content')
        if (content === undefined) throw new ProjectError('invalid', '"content" is required')
        return json(200, store.memoryWrite(projectId, path, content))
      }
      if (method === 'DELETE') {
        store.memoryDelete(projectId, path)
        return json(200, { deleted: true })
      }
      return failure(405, 'method_not_allowed', 'use GET, PUT or DELETE')
    }
    if (section === 'files') {
      if (parts[3] === undefined && method === 'GET') return json(200, { files: store.filesList(projectId) })
      if (parts[3] !== 'raw') return failure(404, 'not_found', 'unknown endpoint')
      const path = requiredPath(url)
      if (method === 'GET') {
        const data = store.fileRead(projectId, path)
        const name = path.split('/').at(-1) ?? 'file'
        // Always a download of opaque bytes: a shared file must never render as a page of this origin.
        return new Response(new Uint8Array(data), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            // An ASCII fallback first, then the real name: some clients ignore one form or the other.
            'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          },
        })
      }
      if (method === 'PUT') {
        const declared = Number(request.headers.get('content-length') ?? '0')
        if (declared > MAX_UPLOAD_BYTES) return failure(413, 'too_large', `a shared file is at most ${MAX_UPLOAD_BYTES} bytes`)
        const data = new Uint8Array(await request.arrayBuffer())
        if (data.byteLength > MAX_UPLOAD_BYTES) return failure(413, 'too_large', `a shared file is at most ${MAX_UPLOAD_BYTES} bytes`)
        return json(200, store.fileWrite(projectId, path, data))
      }
      if (method === 'DELETE') {
        store.fileDelete(projectId, path)
        return json(200, { deleted: true })
      }
      return failure(405, 'method_not_allowed', 'use GET, PUT or DELETE')
    }
    return failure(404, 'not_found', 'unknown endpoint')
  } catch (error: unknown) {
    if (error instanceof ProjectError) {
      return failure(error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400, error.code, error.message)
    }
    const message = error instanceof Error ? error.message : String(error)
    return failure(500, 'internal', message)
  }
}
