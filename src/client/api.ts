/** Browser-side client of the Host half's HTTP API (src/http.ts). */
/** `stopped` is derived by the Host: a thread that claims to work while its session sits idle. */
export type ThreadState = 'working' | 'blocked' | 'review_ready' | 'done' | 'failed' | 'stopped'
export type Waiting = 'approval' | 'question' | 'other' | null
export type CheckState = 'pending' | 'in_progress' | 'completed'

export interface ThreadView {
  readonly id: string
  readonly sessionId: string
  readonly title: string
  readonly brief: string
  readonly startedBy: 'coordinator' | 'user'
  readonly state: ThreadState
  readonly summary: string
  readonly checklist: readonly { readonly content: string; readonly status: CheckState }[]
  readonly resolved: boolean
  /** Shared-folder paths the latest report delivered. */
  readonly files?: readonly string[]
  readonly remindAt?: number
  /** With isolation: the thread's branch, and whether it holds work the project's branch lacks. */
  readonly branch?: string
  readonly unmerged: boolean
  readonly merged: boolean
  /** Set aside: the reminder time has not passed yet. */
  readonly snoozed: boolean
  readonly running: boolean
  readonly waiting: Waiting
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ProjectView {
  readonly id: string
  readonly name: string
  readonly instructions: string
  readonly cwd: string
  readonly sharedDir: string
  /** New threads get their own git branch and directory. */
  readonly isolation: boolean
  /** Whether the working directory is a git repository that threads can branch from. */
  readonly canIsolate: boolean
  /** Number of lines in the project conversation; it grows when someone says something. */
  readonly chat: number
  readonly coordinator: { readonly sessionId: string; readonly running: boolean; readonly waiting: Waiting } | null
  readonly threads: readonly ThreadView[]
}

/** One line of the project conversation. */
export interface ChatEntry {
  readonly seq: number
  readonly at: number
  readonly role: 'user' | 'coordinator' | 'thread'
  readonly text: string
  readonly threadId?: string
  readonly threadTitle?: string
  readonly state?: ThreadState
  readonly files?: readonly string[]
}

export interface FileEntry {
  readonly path: string
  readonly size: number
  readonly updatedAt: number
}

const BASE = 'dsh-projects/api'

export class ApiError extends Error {}

async function call<T>(method: string, path: string, body?: unknown, raw?: Blob): Promise<T> {
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers['x-dsh-projects'] = '1'
  if (body !== undefined) headers['content-type'] = 'application/json'
  // Relative to the document, so the UI keeps working behind a prefix-stripping proxy.
  const response = await fetch(new URL(`${BASE}${path}`, document.baseURI), {
    method, headers, credentials: 'same-origin',
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  })
  const parsed = await response.json().catch(() => undefined) as { error?: { message?: string } } | undefined
  if (!response.ok) throw new ApiError(parsed?.error?.message ?? `HTTP ${response.status}`)
  return parsed as T
}

const project = (id: string) => `/projects/${encodeURIComponent(id)}`
const query = (path: string) => `?path=${encodeURIComponent(path)}`

export const api = {
  state: (revision: string | undefined) =>
    call<{ revision: string; unchanged?: true; projects?: ProjectView[] }>('GET', `/state${revision === undefined ? '' : `?revision=${encodeURIComponent(revision)}`}`),
  createProject: (input: { name: string; cwd?: string; instructions?: string }) =>
    call<{ project: ProjectView }>('POST', '/projects', input),
  updateProject: (id: string, patch: { name?: string; instructions?: string; isolation?: boolean }) =>
    call<{ project: ProjectView }>('POST', project(id), patch),
  deleteProject: (id: string) => call<unknown>('DELETE', project(id)),
  coordinator: (id: string, title: string, message?: string) =>
    call<{ sessionId: string }>('POST', `${project(id)}/coordinator`, message === undefined ? { title } : { title, message }),
  chat: (id: string, after: number) => call<{ entries: ChatEntry[]; total: number }>('GET', `${project(id)}/chat?after=${after}`),
  startThread: (id: string, input: { title: string; brief: string }) =>
    call<{ thread: ThreadView }>('POST', `${project(id)}/threads`, input),
  updateThread: (id: string, threadId: string, patch: { title?: string; resolved?: boolean; message?: string; remindDays?: number; stop?: true; merge?: true }) =>
    call<{ conflict?: string }>('POST', `${project(id)}/threads/${encodeURIComponent(threadId)}`, patch),
  memoryList: (id: string) => call<{ documents: FileEntry[] }>('GET', `${project(id)}/memory`),
  memoryRead: (id: string, path: string) => call<{ content: string }>('GET', `${project(id)}/memory/doc${query(path)}`),
  memoryWrite: (id: string, path: string, content: string) => call<unknown>('PUT', `${project(id)}/memory/doc${query(path)}`, { content }),
  memoryDelete: (id: string, path: string) => call<unknown>('DELETE', `${project(id)}/memory/doc${query(path)}`),
  filesList: (id: string) => call<{ files: FileEntry[] }>('GET', `${project(id)}/files`),
  fileUpload: (id: string, path: string, file: Blob) => call<unknown>('PUT', `${project(id)}/files/raw${query(path)}`, undefined, file),
  fileDelete: (id: string, path: string) => call<unknown>('DELETE', `${project(id)}/files/raw${query(path)}`),
  fileUrl: (id: string, path: string) => new URL(`${BASE}${project(id)}/files/raw${query(path)}`, document.baseURI).href,
}

export type Api = typeof api
