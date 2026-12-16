import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { policySection, runtimeContext } from '../src/prompts.ts'
import { ProjectError, ProjectStore, safeJoin } from '../src/store.ts'

const fresh = (): ProjectStore => new ProjectStore(mkdtempSync(join(tmpdir(), 'dsh-projects-')))

test('a project persists with its threads and is found again by session', () => {
  const store = fresh()
  const project = store.create({ name: '官网 Redesign', instructions: ' 用中文回复 ' })
  assert.equal(project.id, 'redesign')
  assert.equal(project.instructions, '用中文回复')
  store.setCoordinator(project.id, 'session-c')
  const thread = store.addThread(project.id, { sessionId: 'session-1', title: 'Fix export', brief: 'do it', startedBy: 'coordinator' })
  assert.equal(thread.id, 't1')
  assert.equal(store.addThread(project.id, { sessionId: 'session-2', title: '', brief: 'b', startedBy: 'user' }).id, 't2')

  const reopened = new ProjectStore(store.root)
  assert.equal(reopened.roleOf('session-c')?.role, 'coordinator')
  const role = reopened.roleOf('session-1')
  assert.equal(role?.role === 'thread' ? role.thread.title : undefined, 'Fix export')
  assert.equal(reopened.roleOf('session-unknown'), undefined)
})

test('project ids stay unique and names are required', () => {
  const store = fresh()
  assert.equal(store.create({ name: 'Demo' }).id, 'demo')
  assert.equal(store.create({ name: 'Demo' }).id, 'demo-2')
  assert.equal(store.create({ name: '演示' }).id, 'project')
  assert.throws(() => store.create({ name: '  ' }), ProjectError)
  assert.throws(() => store.create({ name: 'x', cwd: '/definitely/not/here' }), /not an existing folder/)
})

test('a report records state and summary and reopens a resolved thread', () => {
  const store = fresh()
  const project = store.create({ name: 'p' })
  store.addThread(project.id, { sessionId: 's1', title: 't', brief: 'b', startedBy: 'user' })
  store.setResolved(project.id, 't1', true)
  const reported = store.report(project.id, 't1', { state: 'review_ready', summary: ' done, see a.md ' })
  assert.equal(reported.state, 'review_ready')
  assert.equal(reported.summary, 'done, see a.md')
  assert.equal(reported.resolved, false)
  assert.equal(reported.reports.length, 1)
  store.setChecklist(project.id, 't1', [{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }])
  assert.equal(store.thread(project.id, 't1').checklist.length, 2)
  assert.throws(() => store.thread(project.id, 't9'), /does not exist/)
})

test('memory documents are indexed once and bounded to the memory folder', () => {
  const store = fresh()
  const project = store.create({ name: 'p' })
  store.memoryWrite(project.id, 'deploy.md', '# Deploy\nUse staging first.')
  store.memoryWrite(project.id, 'deploy.md', 'more', 'append')
  assert.equal(store.memoryRead(project.id, 'deploy.md'), '# Deploy\nUse staging first.\nmore')
  assert.equal(store.memoryIndex(project.id), '- [deploy.md](deploy.md): Deploy\n')
  assert.deepEqual(store.memoryList(project.id).map(entry => entry.path), ['MEMORY.md', 'deploy.md'])
  assert.throws(() => store.memoryWrite(project.id, '../escape.md', 'x'), /outside the project folder/)
  assert.throws(() => store.memoryWrite(project.id, 'notes.txt', 'x'), /markdown/)
  assert.throws(() => store.memoryDelete(project.id, 'MEMORY.md'), /cannot be deleted/)
  store.memoryDelete(project.id, 'deploy.md')
  assert.throws(() => store.memoryRead(project.id, 'deploy.md'), /does not exist/)
})

test('shared files accept uploads and copies from the working directory only', () => {
  const store = fresh()
  const project = store.create({ name: 'p' })
  writeFileSync(join(project.cwd, 'report.md'), 'hello')
  assert.deepEqual(store.fileImport(project.id, 'report.md', 'out/report.md'), { path: 'out/report.md', bytes: 5 })
  assert.equal(store.fileRead(project.id, 'out/report.md').toString(), 'hello')
  const outside = join(mkdtempSync(join(tmpdir(), 'dsh-outside-')), 'secret.txt')
  writeFileSync(outside, 'secret')
  assert.throws(() => store.fileImport(project.id, outside), /outside the working directory/)
  symlinkSync(outside, join(project.cwd, 'link.txt'))
  assert.throws(() => store.fileImport(project.id, 'link.txt'), /outside the working directory/)
  store.fileWrite(project.id, 'a.bin', new Uint8Array([1, 2, 3]))
  assert.deepEqual(store.filesList(project.id).map(entry => entry.path), ['a.bin', 'out/report.md'])
  assert.throws(() => store.fileRead(project.id, '../project.json'), /outside the project folder/)
})

test('removing a project keeps a working directory that still holds work', () => {
  const store = fresh()
  const project = store.create({ name: 'p' })
  store.addThread(project.id, { sessionId: 's1', title: 't', brief: 'b', startedBy: 'user' })
  writeFileSync(join(project.cwd, 'keep.txt'), 'keep')
  store.remove(project.id)
  assert.equal(store.roleOf('s1'), undefined)
  assert.equal(store.list().length, 0)
  assert.equal(readFileSync(join(project.cwd, 'keep.txt'), 'utf8'), 'keep')
})

test('removing a project whose working directory is elsewhere leaves no folder behind', () => {
  const store = fresh()
  const project = store.create({ name: 'Elsewhere', cwd: mkdtempSync(join(tmpdir(), 'dsh-cwd-')) })
  store.memoryWrite(project.id, 'a.md', 'x')
  store.remove(project.id)
  assert.equal(existsSync(store.projectDir(project.id)), false)
})

test('safeJoin normalizes separators and refuses traversal', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-base-'))
  mkdirSync(join(base, 'a'))
  assert.equal(safeJoin(base, '/a\\b.md').relative, 'a/b.md')
  for (const bad of ['..', '../x', 'a/../../x', '']) assert.throws(() => safeJoin(base, bad), ProjectError)
})

test('prompts give each role its policy, the instructions and the memory index', () => {
  const store = fresh()
  const project = store.create({ name: 'Site', instructions: 'Reply in Chinese.' })
  store.setCoordinator(project.id, 'c')
  store.addThread(project.id, { sessionId: 's1', title: 'Fix export', brief: 'b', startedBy: 'coordinator' })
  const coordinator = store.roleOf('c')!
  const thread = store.roleOf('s1')!
  assert.match(policySection(coordinator, '/shared'), /You are the coordinator/)
  assert.match(policySection(coordinator, '/shared'), /Reply in Chinese\./)
  assert.match(policySection(thread, '/shared'), /This thread is t1, titled "Fix export"/)
  assert.match(runtimeContext(coordinator, ''), /project memory is empty[\s\S]*t1 "Fix export" \[working\]/)
  assert.doesNotMatch(runtimeContext(thread, '- [a.md](a.md)'), /project_threads/)
})

test('a report names delivered files that exist in the shared folder and clears a reminder', () => {
  const store = fresh()
  const project = store.create({ name: 'Site' })
  store.addThread(project.id, { sessionId: 's1', title: 'Write notes', brief: 'b', startedBy: 'user' })
  store.fileWrite(project.id, 'notes/a.md', 'hello')
  store.setReminder(project.id, 't1', Date.now() + 60_000)
  assert.throws(() => store.setReminder(project.id, 't1', Date.now() - 1), ProjectError)
  assert.throws(() => store.report(project.id, 't1', { state: 'done', summary: 'x', files: ['missing.md'] }), ProjectError)
  assert.throws(() => store.report(project.id, 't1', { state: 'done', summary: 'x', files: ['../project.json'] }), ProjectError)
  const reported = store.report(project.id, 't1', { state: 'review_ready', summary: 'Notes are ready.', files: ['notes/a.md', '/notes/a.md'] })
  assert.deepEqual(reported.files, ['notes/a.md'])
  assert.equal(reported.remindAt, undefined)
  assert.deepEqual(reported.reports.at(-1)?.files, ['notes/a.md'])
  assert.deepEqual(store.report(project.id, 't1', { state: 'done', summary: 'Nothing left.' }).files, [])
})

test('the project conversation keeps its lines in order, survives a reload and goes with the project', () => {
  const root = mkdtempSync(join(tmpdir(), 'dshp-chat-'))
  const store = new ProjectStore(root)
  const project = store.create({ name: 'Chat' })
  let changes = 0
  store.onChange(() => { changes += 1 })
  assert.equal(store.chatAppend(project.id, { role: 'user', text: '   ' }), undefined)
  store.chatAppend(project.id, { role: 'user', text: '做个登录页' })
  store.chatAppend(project.id, { role: 'thread', text: '写好了', threadId: 't1', threadTitle: '登录页', state: 'done', files: ['a.txt'] })
  store.chatAppend(project.id, { role: 'coordinator', text: '登录页已完成。' })
  assert.equal(changes, 3)
  assert.deepEqual(store.chatList(project.id).entries.map(entry => [entry.seq, entry.role]), [[1, 'user'], [2, 'thread'], [3, 'coordinator']])
  assert.deepEqual(store.chatList(project.id, 2).entries.map(entry => entry.text), ['登录页已完成。'])
  assert.equal(store.chatList(project.id, 0, 0).total, 3)
  const reloaded = new ProjectStore(root)
  assert.deepEqual(reloaded.chatList(project.id).entries.map(entry => entry.seq), [1, 2, 3])
  assert.equal(reloaded.chatList(project.id).entries[1]?.state, 'done')
  reloaded.remove(project.id)
  assert.throws(() => reloaded.chatList(project.id), /project/)
})

test('decisions take two to four options, and a new question or a report closes the one before', () => {
  const store = new ProjectStore(mkdtempSync(join(tmpdir(), 'dshp-decide-')))
  const project = store.create({ name: 'Decide' })
  store.addThread(project.id, { sessionId: 's1', title: 'One', brief: 'b', startedBy: 'user' })
  const options = [{ label: 'A', consequence: 'a' }, { label: 'B', consequence: 'b' }]
  assert.throws(() => store.addDecision(project.id, { question: 'Q', options: options.slice(0, 1), recommended: 0 }), /two to four/)
  assert.throws(() => store.addDecision(project.id, { question: 'Q', options, recommended: 2 }), /recommended/)
  assert.throws(() => store.addDecision(project.id, { question: ' ', options, recommended: 0 }), /question/)
  const first = store.addDecision(project.id, { threadId: 't1', question: 'First?', options, recommended: 1, reason: 'B is safer.' })
  const fromCoordinator = store.addDecision(project.id, { question: 'Coordinator?', options, recommended: 0 })
  const second = store.addDecision(project.id, { threadId: 't1', question: 'Second?', options, recommended: 0 })
  assert.deepEqual([first.id, fromCoordinator.id, second.id], ['d1', 'd2', 'd3'])
  assert.equal(store.decision(project.id, 'd1').closed, true)
  assert.throws(() => store.answerDecision(project.id, 'd1', 0), /no longer open/)
  assert.equal(store.decision(project.id, 'd2').closed, undefined)
  store.closeDecisions(project.id, 't1')
  assert.equal(store.decision(project.id, 'd3').closed, true)
  assert.equal(store.answerDecision(project.id, 'd2', 1).answer, 1)
  assert.throws(() => store.answerDecision(project.id, 'd2', 0), /already answered/)
})

test('messages sent into a thread are kept in order', () => {
  const store = new ProjectStore(mkdtempSync(join(tmpdir(), 'dshp-notes-')))
  const project = store.create({ name: 'Notes' })
  store.addThread(project.id, { sessionId: 's1', title: 'One', brief: 'b', startedBy: 'user' })
  store.addNote(project.id, 't1', { from: 'user', text: ' add a test ' })
  store.addNote(project.id, 't1', { from: 'thread', fromThread: 't2', text: 'done on my side' })
  assert.deepEqual(store.thread(project.id, 't1').notes?.map(note => [note.from, note.fromThread, note.text]), [['user', undefined, 'add a test'], ['thread', 't2', 'done on my side']])
})
