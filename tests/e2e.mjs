// End-to-end check of the Projects panel against a running dsh.
//
//   dsh web --no-open            # prints http://127.0.0.1:3080/?token=...
//   DSH_URL='http://127.0.0.1:3080/?token=...' node tests/e2e.mjs [ui] [en] [threads]
//
// Against dsh Desktop, start it with a renderer debug port (the development build opens 9222) and give that
// instead of DSH_URL. Desktop has one window in one language, so run `ui threads` with the app in Chinese
// and `en` with the app in English:
//
//   DSH_CDP='http://127.0.0.1:9222' node tests/e2e.mjs ui threads
//
// `ui` and `en` need no model. `threads` starts real threads, so it needs a working model and spends tokens.
// With DSH_HOME set to that dsh's home, `threads` also reads the session log to prove the stop reminder fired.
// Needs Playwright with a Chromium it can launch. Everything it creates is in projects named "E2E ...",
// which it deletes again unless KEEP=1.
import { createHash, randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const { chromium } = createRequire(import.meta.url)('playwright')
const url = process.env.DSH_URL
const cdp = process.env.DSH_CDP
if (url === undefined && cdp === undefined) throw new Error('set DSH_URL to the address dsh web printed, token included, or DSH_CDP to dsh Desktop\'s renderer debug address')
const parts = process.argv.length > 2 ? process.argv.slice(2) : ['ui', 'en', 'threads']
const keep = process.env.KEEP === '1'
const shots = process.env.SHOTS

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || detail === '' ? '' : ` — ${detail}`}`)
}
const sha = data => createHash('sha256').update(data).digest('hex')
const CJK = /[㐀-鿿]/

// Chromium names downloads in the system encoding; without a UTF-8 locale a non-ASCII name becomes "download".
const browser = cdp === undefined
  ? await chromium.launch({ env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } })
  : await chromium.connectOverCDP(cdp)

/** The Desktop window: the one page Electron serves from its own scheme. Nothing here may close it. */
async function desktopPage(locale) {
  const page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().startsWith('dsh-app://'))
  if (page === undefined) throw new Error('no dsh Desktop window found on DSH_CDP')
  const language = await page.evaluate(() => document.documentElement.lang || navigator.language)
  if (language.slice(0, 2) !== locale.slice(0, 2)) throw new Error(`dsh Desktop runs in "${language}"; this part needs ${locale}`)
  await page.setViewportSize({ width: 1440, height: 900 }).catch(() => undefined)
  return { context: { close: async () => undefined }, page }
}

async function open(locale) {
  const { context, page } = cdp === undefined ? await (async () => {
    const context = await browser.newContext({ locale, viewport: { width: 1440, height: 900 }, acceptDownloads: true })
    return { context, page: await context.newPage() }
  })() : await desktopPage(locale)
  const errors = []
  page.on('pageerror', error => errors.push(String(error)))
  if (cdp === undefined) await page.goto(url)
  const entry = page.getByRole('button', { name: locale.startsWith('zh') ? '项目' : 'Projects', exact: true })
  await entry.first().click({ timeout: 30_000 })
  await page.locator('.dshp-root').waitFor()
  const api = (method, path, body) => page.evaluate(async ([method, path, body]) => {
    const response = await fetch(new URL(`dsh-projects/api${path}`, document.baseURI), {
      method, credentials: 'same-origin',
      headers: { 'x-dsh-projects': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json().catch(() => undefined) }
  }, [method, path, body])
  const project = async name => (await api('GET', '/state')).body.projects.find(candidate => candidate.name === name)
  const create = async (name, instructions = '') => {
    await page.locator('.dshp-rail-head button').click()
    await page.locator('.dshp-form input').first().fill(name)
    if (instructions !== '') await page.locator('.dshp-form textarea').fill(instructions)
    await page.locator('.dshp-form button[type=submit]').click()
    await page.locator('.dshp-project-name', { hasText: name }).waitFor()
    return (await project(name)).id
  }
  const tab = index => page.locator('.dshp-tab').nth(index).click()
  const shot = async (name) => { if (shots !== undefined) await page.screenshot({ path: `${shots}/${name}.png` }) }
  const until = async (probe, timeout = 15_000) => {
    const end = Date.now() + timeout
    for (;;) {
      const value = await probe()
      if (value) return value
      if (Date.now() > end) return value
      await page.waitForTimeout(500)
    }
  }
  return { context, page, errors, api, project, create, tab, shot, until }
}

async function download(page, link) {
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()])
  return { name: file.suggestedFilename(), data: readFileSync(await file.path()) }
}

async function ui() {
  console.log('\n# Panel without a model (zh-CN)')
  const { context, page, errors, api, project, create, tab, shot, until } = await open('zh-CN')
  const name = `E2E 界面 ${Date.now()}`
  const id = await create(name, '用中文回复。')
  check('new project appears and is selected', (await project(name))?.instructions === '用中文回复。')

  // Files: upload two files through the picker, download both, delete one.
  check('a project opens on its conversation, with a box to write in', await page.locator('.dshp-tab-active').innerText() === '对话' && await page.locator('.dshp-chat-composer textarea').count() === 1)
  await tab(3)
  const text = Buffer.from('你好，项目 hello\n')
  const binary = randomBytes(300 * 1024)
  await page.locator('.dshp-root input[type=file]').setInputFiles([
    { name: '说明 notes.txt', mimeType: 'text/plain', buffer: text },
    { name: 'data.bin', mimeType: 'application/octet-stream', buffer: binary },
  ])
  await page.locator('.dshp-file', { hasText: 'data.bin' }).waitFor()
  check('uploaded files are listed', await page.locator('.dshp-file').count() === 2)
  const listed = (await api('GET', `/projects/${id}/files`)).body.files
  check('uploads are stored with their sizes', listed.find(file => file.path === 'data.bin')?.size === binary.length && listed.find(file => file.path === '说明 notes.txt')?.size === text.length, JSON.stringify(listed))
  const gotText = await download(page, page.locator('.dshp-file', { hasText: '说明 notes.txt' }).locator('a'))
  check('text file downloads with its name and bytes', gotText.name === '说明 notes.txt' && gotText.data.equals(text), gotText.name)
  const gotBinary = await download(page, page.locator('.dshp-file', { hasText: 'data.bin' }).locator('a'))
  check('binary file downloads byte for byte', gotBinary.name === 'data.bin' && sha(gotBinary.data) === sha(binary))
  await shot('files')
  await page.locator('.dshp-file', { hasText: 'data.bin' }).locator('button').click()
  await page.locator('.dshp-file', { hasText: 'data.bin' }).waitFor({ state: 'detached' })
  check('deleting a file removes it', (await api('GET', `/projects/${id}/files`)).body.files.length === 1)

  // Memory: add a document, edit and save it, see the index pointer, delete it.
  await tab(2)
  await page.locator('.dshp-doclist > button.dshp-button-quiet').click()
  await page.locator('.dshp-doclist form input').fill('deploy')
  await page.locator('.dshp-doclist form input').press('Enter')
  await page.locator('.dshp-doc-active', { hasText: 'deploy.md' }).waitFor()
  await page.locator('.dshp-editor-text').fill('# 部署\n\n每周五发布。\n')
  await page.locator('.dshp-editor .dshp-button-primary').click()
  const saved = await until(async () => (await api('GET', `/projects/${id}/memory/doc?path=deploy.md`)).body.content === '# 部署\n\n每周五发布。\n')
  check('memory document is saved from the editor', saved)
  check('new memory document is pointed to from MEMORY.md', (await api('GET', `/projects/${id}/memory/doc?path=MEMORY.md`)).body.content.includes('deploy.md'))
  await shot('memory')
  await page.locator('.dshp-editor .dshp-button-danger').click()
  await page.locator('.dshp-doc', { hasText: 'deploy.md' }).waitFor({ state: 'detached' })
  check('memory document is deleted', (await api('GET', `/projects/${id}/memory`)).body.documents.every(doc => doc.path !== 'deploy.md'))

  // Settings: rename, change the instructions, then delete the project with its confirmation.
  await tab(4)
  const renamed = `${name} 改名`
  check('a project made with its own folder isolates threads by default', (await project(name)).isolation === true)
  await page.locator('.dshp-tabpanel .dshp-form input[type=checkbox]').uncheck()
  await page.locator('.dshp-tabpanel .dshp-form input.dshp-input').fill(renamed)
  await page.locator('.dshp-tabpanel .dshp-form textarea').fill('回答要简短。')
  await page.locator('.dshp-tabpanel .dshp-form .dshp-button-primary').click()
  const after = await until(() => project(renamed))
  check('name and instructions are saved', after?.instructions === '回答要简短。')
  check('thread isolation can be switched off', after?.isolation === false)
  check('the rail shows the new name', await until(async () => await page.locator('.dshp-project', { hasText: renamed }).count() === 1))
  await shot('settings')
  await page.locator('.dshp-tabpanel .dshp-button-danger').click()
  check('delete asks for confirmation first', (await project(renamed)) !== undefined && await page.locator('.dshp-tabpanel .dshp-button-danger').count() === 1)
  await shot('delete-confirm')
  await page.locator('.dshp-tabpanel .dshp-button-danger').click()
  await page.locator('.dshp-project', { hasText: renamed }).waitFor({ state: 'detached' })
  check('deleted project is gone from the panel and the Host', (await project(renamed)) === undefined)
  check('its files are no longer served', (await api('GET', `/projects/${id}/files`)).status === 404)
  check('no page errors', errors.length === 0, errors.join(' | '))
  await context.close()
}

async function en() {
  console.log('\n# English locale (en-US)')
  const { context, page, errors, api, project, create, tab, shot } = await open('en-US')
  check('panel title is English', (await page.locator('.dshp-title').innerText()) === 'Projects')
  const name = `E2E English ${Date.now()}`
  const id = await create(name)
  await api('PUT', `/projects/${id}/files/raw?path=a.txt`, {})
  const seen = []
  for (const index of [0, 1, 2, 3, 4]) {
    await tab(index)
    await page.waitForTimeout(400)
    const main = await page.locator('.dshp-main').innerText()
    const placeholders = await page.locator('.dshp-main [placeholder]').evaluateAll(nodes => nodes.map(node => node.getAttribute('placeholder')))
    seen.push(`${main}\n${placeholders.join('\n')}`)
    await shot(`en-${index}`)
  }
  check('no Chinese text on any tab', seen.every(text => !CJK.test(text)), seen.find(text => CJK.test(text))?.slice(0, 200))
  const tabs = await page.locator('.dshp-tab').allInnerTexts()
  check('tab labels are English', tabs[0] === 'Chat' && /^Threads/.test(tabs[1]) && tabs[2] === 'Memory' && tabs[3] === 'Files', tabs.join(','))
  check('no raw locale keys leak', seen.every(text => !/dsh\.projects\.|\b(thread|group|state|form|files|memory|settings|chat)\.[a-z]+\b/.test(text)))
  if (!keep) await api('DELETE', `/projects/${id}`)
  check('no page errors', errors.length === 0, errors.join(' | '))
  await context.close()
  return project
}

async function threads() {
  console.log('\n# Threads with a real model (zh-CN)')
  const { context, page, errors, api, project, create, shot, until } = await open('zh-CN')
  const name = `E2E 线程 ${Date.now()}`
  const id = await create(name, '用中文回复。')
  const thread = async handle => (await project(name)).threads.find(candidate => candidate.id === handle)
  const card = title => page.locator('.dshp-thread', { hasText: title })
  const group = title => card(title).locator('xpath=ancestor::section[1]').locator('.dshp-group')
  const start = async (title, brief) => {
    await page.locator('.dshp-tab').nth(1).click()
    await page.locator('.dshp-newthread-open').click()
    await page.locator('.dshp-newthread input.dshp-input').fill(title)
    await page.locator('.dshp-newthread textarea').fill(brief)
    await page.locator('.dshp-newthread .dshp-button-primary').click()
    await card(title).waitFor()
  }
  const settled = handle => until(async () => {
    const now = await thread(handle)
    return now !== undefined && !now.running && now.state !== 'working' ? now : undefined
  }, 240_000)

  // 1. A thread started from the panel works, shows a checklist, delivers a file and reports.
  await start('写一份说明', '先用 project_checklist 列出两步。然后在工作目录创建 notes.md，内容是一行“第一版”。用 project_file_save 把它存入共享文件夹，最后用 project_report 汇报 review_ready，并在 files 里列出 notes.md。')
  const first = await settled('t1')
  check('thread reports review_ready', first?.state === 'review_ready', JSON.stringify(first?.state))
  check('thread posted a checklist', (first?.checklist.length ?? 0) >= 2)
  check('report names the delivered file', JSON.stringify(first?.files) === '["notes.md"]', JSON.stringify(first?.files))
  await card('写一份说明').locator('.dshp-output').waitFor()
  const delivered = await download(page, card('写一份说明').locator('.dshp-output'))
  check('delivered file downloads from the thread card', delivered.name === 'notes.md' && delivered.data.toString().includes('第一版'), delivered.data.toString().slice(0, 80))
  check('thread is listed under "needs you"', (await group('写一份说明').innerText()).startsWith('需要你处理'))
  await shot('thread-review-ready')

  // 1b. The thread worked on its own branch; merging it from the card lands the work in the project.
  check('thread worked on a branch of its own that is not merged yet', first?.branch !== undefined && first.unmerged === true, `${first?.branch} ${first?.unmerged}`)
  await card('写一份说明').getByRole('button', { name: '合并', exact: true }).click()
  check('merging from the card marks the thread merged', await until(async () => (await thread('t1')).merged === true))
  check('the merge button goes away once merged', await until(async () => await card('写一份说明').getByRole('button', { name: '合并', exact: true }).count() === 0))

  // 2. Rename from the card.
  await card('写一份说明').getByRole('button', { name: '重命名' }).click()
  // While renaming, the title is an input's value, so the card can no longer be found by its text.
  await page.locator('.dshp-thread-head input').fill('写项目说明')
  await page.locator('.dshp-thread-head input').press('Enter')
  await card('写项目说明').waitFor()
  check('thread is renamed', (await thread('t1')).title === '写项目说明')

  // 3. Set aside with a reminder, then cancel it.
  await card('写项目说明').getByRole('button', { name: '稍后提醒' }).click()
  await card('写项目说明').getByRole('button', { name: '3 天后' }).click()
  await card('写项目说明').locator('.dshp-badge-snoozed').waitFor()
  check('reminder moves the thread to "reminder set"', (await group('写项目说明').innerText()).startsWith('已设提醒') && (await thread('t1')).snoozed === true)
  check('a thread set aside no longer counts as needing you', await page.locator('.dshp-project-active .dshp-count-attention').count() === 0)
  await shot('thread-snoozed')
  await card('写项目说明').getByRole('button', { name: '取消提醒' }).click()
  await card('写项目说明').locator('.dshp-badge-snoozed').waitFor({ state: 'detached' })
  check('cancelling the reminder brings it back', (await group('写项目说明').innerText()).startsWith('需要你处理'))

  // 4. Resolve, then reply: a message reopens the thread and it reports again.
  await card('写项目说明').getByRole('button', { name: '标记为已解决' }).click()
  await until(async () => (await thread('t1')).resolved)
  check('resolved thread moves to "resolved"', await until(async () => (await group('写项目说明').innerText()).startsWith('已解决')))
  check('a resolved thread is folded to one line', await card('写项目说明').getByRole('button', { name: '回复', exact: true }).count() === 0)
  await card('写项目说明').locator('.dshp-fold').click()
  await card('写项目说明').getByRole('button', { name: '回复', exact: true }).click()
  await card('写项目说明').locator('.dshp-reply textarea').fill('在 notes.md 末尾再加一行“第二版”，重新存入共享文件夹，然后汇报 done，files 里仍然列出 notes.md。')
  await card('写项目说明').locator('.dshp-reply .dshp-button-primary').click()
  const reopened = await until(async () => { const now = await thread('t1'); return !now.resolved && (now.running || now.state === 'working') })
  check('a reply reopens the thread and it works again', reopened)
  const second = await settled('t1')
  check('thread reports again after the reply', second?.state === 'done' && second.reports.length === 2, `${second?.state} ${second?.reports.length}`)
  const again = await download(page, card('写项目说明').locator('.dshp-output'))
  check('the shared file carries the follow-up change', again.data.toString().includes('第二版'), again.data.toString().slice(0, 80))
  check('new work after a merge shows as not merged again', (await thread('t1')).unmerged === true)

  // 5. A thread that stops without reporting is reminded once.
  await start('只打个招呼', '只回复两个字“好的”，然后直接结束。这一步不要调用任何工具。')
  const quiet = await until(async () => { const now = await thread('t2'); return now !== undefined && !now.running && Date.now() - now.createdAt > 8000 ? now : undefined }, 180_000)
  console.log(`  t2 after its turn: state=${quiet?.state} reports=${quiet?.reports.length} session=${quiet?.sessionId}`)
  check('a silent thread ends reported or shown as stopped, never as working', quiet !== undefined && quiet.state !== 'working', quiet?.state)
  if (process.env.DSH_HOME !== undefined && quiet !== undefined) {
    // The session log shows the order of events: a step with no tool call, the reminder, then the report.
    const log = readdirSync(join(process.env.DSH_HOME, 'sessions'), { recursive: true }).find(entry => entry.includes(quiet.sessionId) && entry.endsWith('.zstd'))
    const events = zstdDecompressSync(readFileSync(join(process.env.DSH_HOME, 'sessions', log))).toString().split('\n').filter(line => line !== '').map(line => JSON.parse(line))
    const reminder = events.findIndex(event => event.type === 'user/message' && JSON.stringify(event.data).includes('about to stop without reporting'))
    const report = events.findIndex(event => event.type === 'tool/call' && event.data.name === 'project_report')
    check('the reminder was delivered once, after a step without a report', reminder > 0 && events.filter(event => event.type === 'user/message' && JSON.stringify(event.data).includes('about to stop without reporting')).length === 1)
    // The brief forbids tools, so the model may obey the reminder or the brief. Either way the panel must tell the truth.
    if (report === -1) check('a thread that ignored the reminder is shown as stopped and needing you', quiet.state === 'stopped' && quiet.reports.length === 0, quiet.state)
    else check('the thread reported only after the reminder', report > reminder, `reminder=${reminder} report=${report}`)
  }

  // 6. The coordinator starts a thread; that thread reads and messages another thread; the coordinator resolves it.
  await page.locator('.dshp-tab').nth(0).click()
  const before = (await api('GET', `/projects/${id}/chat`)).body.total
  await page.locator('.dshp-chat-composer textarea').fill('请开一个新线程，标题“核对说明线程”。让它用 project_thread_read 读取线程 t1 的汇报，再用 project_thread_message 给 t1 发一条消息：“收到，无需修改，请直接再次汇报 done。” 然后它自己汇报 done。等它汇报 done 之后，你用 project_thread_resolve 把这个新线程标记为已解决，并用 project_thread_rename 把它改名为“核对完成”。')
  await page.locator('.dshp-chat-composer .dshp-button-primary').click()
  check('what the person wrote shows in the conversation', await until(async () => await page.locator('.dshp-chat-user', { hasText: '核对说明线程' }).count() === 1))
  const third = await until(async () => { const now = await thread('t3'); return now?.resolved === true && now.title === '核对完成' ? now : undefined }, 300_000)
  const t3 = third || await thread('t3')
  check('coordinator started a thread', t3 !== undefined && t3.startedBy === 'coordinator')
  check('that thread reported done', t3?.reports.at(-1)?.state === 'done', JSON.stringify(t3?.reports.at(-1)))
  check('coordinator resolved and renamed it', t3?.resolved === true && t3?.title === '核对完成', `${t3?.resolved} ${t3?.title}`)
  const t1 = await until(async () => { const now = await thread('t1'); return now.reports.length >= 3 && !now.running ? now : undefined }, 180_000)
  check('thread-to-thread message reached t1 and it reported again', t1 !== undefined && t1 !== false, `reports=${(await thread('t1')).reports.length}`)
  // The conversation holds the whole exchange: the person's message, the thread's report, the coordinator's answer.
  const said = await until(async () => {
    const lines = (await api('GET', `/projects/${id}/chat?after=${before}`)).body.entries
    return lines.some(line => line.role === 'coordinator') && !(await project(name)).coordinator.running ? lines : undefined
  }, 120_000) || []
  check('the conversation recorded the person, the thread report and the coordinator', said[0]?.role === 'user' && said.some(line => line.role === 'thread' && line.threadId === 't3' && line.state === 'done') && said.at(-1)?.role === 'coordinator', JSON.stringify(said.map(line => [line.role, line.threadId, line.text.slice(0, 40)])))
  await page.locator('.dshp-tab').nth(0).click()
  check('the coordinator\'s answer shows in the conversation', await until(async () => await page.locator('.dshp-chat-coordinator').count() >= 1))
  check('the thread\'s report shows in the conversation', await page.locator('.dshp-chat-thread', { hasText: '核对' }).count() >= 1)
  await shot('chat-final')
  await page.locator('.dshp-chat-thread .dshp-chat-view').first().click()
  check('"view thread" goes to the threads tab', (await page.locator('.dshp-tab-active').innerText()).startsWith('线程'))
  await shot('threads-final')
  const state = await project(name)
  console.log(`  project ${id}: coordinator=${state.coordinator?.sessionId} threads=${state.threads.map(entry => `${entry.id}:${entry.state}${entry.resolved ? ':resolved' : ''}`).join(' ')}`)
  if (!keep) await api('DELETE', `/projects/${id}`)
  check('no page errors', errors.length === 0, errors.join(' | '))
  await context.close()
}

try {
  if (parts.includes('ui')) await ui()
  if (parts.includes('en')) await en()
  if (parts.includes('threads')) await threads()
} finally {
  await browser.close()
}
console.log(failed === 0 ? '\nall checks passed' : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
