import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API_PREFIX, handle, type ApiRuntime } from '../src/http.ts'
import { ProjectStore } from '../src/store.ts'

function setup() {
  const store = new ProjectStore(mkdtempSync(join(tmpdir(), 'dsh-projects-http-')))
  const sent: string[] = []
  let sessions = 0
  const running = new Set<string>()
  const runtime: ApiRuntime = {
    activity: async sessionId => ({ running: running.has(sessionId), waiting: null }),
    ensureCoordinator: async (projectId) => {
      const existing = store.get(projectId).coordinatorSessionId
      if (existing !== undefined) return existing
      store.setCoordinator(projectId, 'session-coordinator')
      return 'session-coordinator'
    },
    startThread: async (projectId, input) => {
      sessions += 1
      const thread = store.addThread(projectId, { sessionId: `session-${sessions}`, ...input, startedBy: 'user' })
      running.add(thread.sessionId)
      return thread
    },
    renameThread: async (projectId, threadId, title) => store.renameThread(projectId, threadId, title),
    stopSession: (sessionId) => running.delete(sessionId),
    retireProject: async projectId => store.get(projectId).threads.filter(thread => running.delete(thread.sessionId)).length,
    mergeThread: (projectId, threadId) => ({ thread: store.setCommits(projectId, threadId, { mergedHead: store.thread(projectId, threadId).head }), into: 'main', commits: 1 }),
    messageThread: async (_projectId, threadId, text) => { sent.push(`${threadId}:${text}`); return 'm1' },
    queued: () => [],
    answerDecision: async (projectId, decisionId, choice) => {
      const decision = store.answerDecision(projectId, decisionId, choice)
      sent.push(`${decision.threadId ?? 'coordinator'}:picked ${decision.options[choice]?.label}`)
      return decision
    },
    messageCoordinator: async (projectId, text) => {
      sent.push(`coordinator:${text}`)
      return { messageId: 'm2', sessionId: await runtime.ensureCoordinator(projectId) }
    },
  }
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { 'x-dsh-projects': '1' }) => {
    const response = await handle(new Request(`http://localhost${API_PREFIX}${path}`, {
      method, headers, body: (body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit | undefined,
    }), store, runtime)
    const type = response.headers.get('content-type') ?? ''
    return { status: response.status, headers: response.headers, body: type.includes('json') ? await response.json() as any : new Uint8Array(await response.arrayBuffer()) }
  }
  return { store, call, sent, running }
}

test('projects, threads and the coordinator through the API', async () => {
  const { call, sent, running } = setup()
  assert.equal((await call('POST', '/projects', { name: 'Demo', instructions: 'Be brief.' })).status, 201)
  assert.equal((await call('POST', '/projects', {})).status, 400)
  assert.equal((await call('POST', '/projects/demo/threads', { title: 'Fix export', brief: 'Make it work.' })).status, 201)
  assert.equal((await call('POST', '/projects/demo/coordinator', { message: 'hello' })).body.sessionId, 'session-coordinator')
  await call('POST', '/projects/demo/threads/t1', { message: 'also add a test', resolved: true })
  assert.deepEqual(sent, ['coordinator:hello', 't1:also add a test'])

  const state = (await call('GET', '/state')).body
  const thread = state.projects[0].threads[0]
  assert.deepEqual([thread.state, thread.running, thread.resolved], ['working', true, true])
  assert.equal((await call('GET', `/state?revision=${encodeURIComponent(state.revision)}`)).body.unchanged, true)
  running.clear()
  assert.notEqual((await call('GET', `/state?revision=${encodeURIComponent(state.revision)}`)).body.unchanged, true)

  assert.equal((await call('POST', '/projects/demo', { name: 'Demo 2' })).body.project.name, 'Demo 2')
  assert.equal((await call('GET', '/projects/nope/memory')).status, 404)
  assert.equal((await call('DELETE', '/projects/demo')).status, 200)
  assert.equal((await call('GET', '/state')).body.projects.length, 0)
})

test('a quiet thread that never reported is shown as stopped', async () => {
  const { store, call, running } = setup()
  await call('POST', '/projects', { name: 'Demo' })
  await call('POST', '/projects/demo/threads', { title: 't', brief: 'b' })
  running.clear()
  const project = store.get('demo')
  // Age the record past the grace period without waiting for it.
  Object.assign(project.threads[0]!, { updatedAt: Date.now() - 60_000 })
  assert.equal((await call('GET', '/state')).body.projects[0].threads[0].state, 'stopped')
})

test('mutations need the intent header', async () => {
  const { call } = setup()
  const refused = await call('POST', '/projects', { name: 'Demo' }, {})
  assert.equal(refused.status, 403)
  assert.equal((await call('GET', '/state', undefined, {})).status, 200)
})

test('memory and files round-trip, and files are served as downloads', async () => {
  const { call } = setup()
  await call('POST', '/projects', { name: 'Demo' })
  assert.equal((await call('PUT', '/projects/demo/memory/doc?path=notes.md', { content: '# Notes' })).status, 200)
  assert.equal((await call('GET', '/projects/demo/memory/doc?path=notes.md')).body.content, '# Notes')
  assert.equal((await call('PUT', '/projects/demo/memory/doc?path=..%2Fx.md', { content: 'x' })).status, 400)
  assert.equal((await call('DELETE', '/projects/demo/memory/doc?path=notes.md')).status, 200)

  const page = new TextEncoder().encode('<script>alert(1)</script>')
  assert.equal((await call('PUT', '/projects/demo/files/raw?path=docs%2Fpage.html', page)).status, 200)
  assert.deepEqual((await call('GET', '/projects/demo/files')).body.files.map((file: { path: string }) => file.path), ['docs/page.html'])
  const download = await call('GET', '/projects/demo/files/raw?path=docs%2Fpage.html')
  assert.equal(download.headers.get('content-type'), 'application/octet-stream')
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment/)
  assert.deepEqual(download.body, page)
  assert.equal((await call('GET', '/projects/demo/files/raw?path=..%2Fproject.json')).status, 400)
  assert.equal((await call('DELETE', '/projects/demo/files/raw?path=docs%2Fpage.html')).status, 200)
})

test('a thread is renamed, set aside with a reminder and brought back', async () => {
  const { call } = setup()
  const id = (await call('POST', '/projects', { name: 'Site' })).body.project.id as string
  await call('POST', `/projects/${id}/threads`, { title: 'Fix export', brief: 'do it' })
  assert.equal((await call('POST', `/projects/${id}/threads/t1`, { title: 'Fix CSV export' })).body.thread.title, 'Fix CSV export')
  assert.equal((await call('POST', `/projects/${id}/threads/t1`, { remindDays: 3 })).status, 200)
  const snoozed = (await call('GET', '/state')).body.projects[0].threads[0]
  assert.equal(snoozed.snoozed, true)
  assert.ok(snoozed.remindAt > Date.now() + 2 * 86_400_000)
  for (const bad of [-1, 31, 'soon']) assert.equal((await call('POST', `/projects/${id}/threads/t1`, { remindDays: bad })).status, 400)
  await call('POST', `/projects/${id}/threads/t1`, { remindDays: 0 })
  assert.equal((await call('GET', '/state')).body.projects[0].threads[0].snoozed, false)
  // A reminder that has passed puts the thread back, and the revision changes so the panel notices.
  await call('POST', `/projects/${id}/threads/t1`, { remindDays: 20 / 86_400_000 })
  const before = (await call('GET', '/state')).body
  assert.equal(before.projects[0].threads[0].snoozed, true)
  await new Promise(resolve => setTimeout(resolve, 40))
  const after = (await call('GET', `/state?revision=${encodeURIComponent(before.revision)}`)).body
  assert.equal(after.unchanged, undefined)
  assert.equal(after.projects[0].threads[0].snoozed, false)
})

test('stopping a thread and deleting a project stop the sessions that are running', async () => {
  const { call, running } = setup()
  const id = (await call('POST', '/projects', { name: 'Site' })).body.project.id as string
  await call('POST', `/projects/${id}/threads`, { title: 'One', brief: 'do it' })
  await call('POST', `/projects/${id}/threads`, { title: 'Two', brief: 'do it' })
  assert.equal(running.size, 2)
  await call('POST', `/projects/${id}/threads/t1`, { stop: true })
  assert.equal(running.size, 1)
  const deleted = (await call('DELETE', `/projects/${id}`)).body
  assert.deepEqual(deleted, { deleted: true, stopped: 1 })
  assert.equal(running.size, 0)
})

test('a folder made for the project is a repository and isolates threads; a plain folder does not', async () => {
  const { call } = setup()
  const own = (await call('POST', '/projects', { name: 'Own' })).body.project
  assert.equal(own.isolation, true)
  assert.equal(own.canIsolate, true)
  const plain = (await call('POST', '/projects', { name: 'Plain', cwd: mkdtempSync(join(tmpdir(), 'dsh-plain-')) })).body.project
  assert.equal(plain.isolation, false)
  assert.equal((await call('POST', `/projects/${plain.id}`, { isolation: true })).status, 400)
  assert.equal((await call('POST', `/projects/${own.id}`, { isolation: false })).body.project.isolation, false)
})

test('a decision is shown with the project, answered once, and the pick goes to whoever asked', async () => {
  const { store, call, sent } = setup()
  const id = (await call('POST', '/projects', { name: 'Pick' })).body.project.id as string
  await call('POST', `/projects/${id}/threads`, { title: 'One', brief: 'do it' })
  const asked = store.addDecision(id, { threadId: 't1', question: 'Which database?', options: [{ label: 'SQLite', consequence: 'One file.' }, { label: 'Postgres', consequence: 'Needs a server.' }], recommended: 0 })
  const shown = (await call('GET', '/state')).body.projects.find((project: { id: string }) => project.id === id).decisions
  assert.deepEqual([shown.length, shown[0].id, shown[0].threadId, shown[0].answer], [1, asked.id, 't1', undefined])
  assert.equal((await call('POST', `/projects/${id}/decisions/${asked.id}`, { choice: 5 })).status, 400)
  assert.equal((await call('POST', `/projects/${id}/decisions/${asked.id}`, { choice: 1 })).body.decision.answer, 1)
  assert.equal((await call('POST', `/projects/${id}/decisions/${asked.id}`, { choice: 0 })).status, 409)
  assert.equal((await call('POST', `/projects/${id}/decisions/d9`, { choice: 0 })).status, 404)
  assert.deepEqual(sent, ['t1:picked Postgres'])
})
