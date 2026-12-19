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
// SHOTS=<folder> saves screenshots along the way, at SCALE times the pixel density (default 1).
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
    const context = await browser.newContext({ locale, viewport: { width: 1440, height: 900 }, acceptDownloads: true, deviceScaleFactor: Number(process.env.SCALE ?? 1) })
    return { context, page: await context.newPage() }
  })() : await desktopPage(locale)
  const errors = []
  page.on('pageerror', error => errors.push(String(error)))
  if (cdp === undefined) await page.goto(url)
  // A fresh dsh home greets with a notice that covers the page; it is closed once.
  const notice = page.locator('[role=presentation] button', { hasText: /^(继续|Continue)$/ })
  await notice.first().click({ timeout: 4000 }).catch(() => undefined)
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
  /** Open one of the panels beside the conversation: overview, library, memory or settings. */
  const view = async (name) => {
    const panel = page.locator(`.dshp-side.dshp-${name}`)
    if (await panel.count() === 0) await page.locator(`.dshp-view[data-view=${name}]`).click()
    await panel.waitFor()
  }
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
  return { context, page, errors, api, project, create, view, shot, until }
}

async function download(page, link) {
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()])
  return { name: file.suggestedFilename(), data: readFileSync(await file.path()) }
}

async function ui() {
  console.log('\n# Panel without a model (zh-CN)')
  const { context, page, errors, api, project, create, view, shot, until } = await open('zh-CN')
  const name = `E2E 界面 ${Date.now()}`
  const id = await create(name, '用中文回复。')
  check('new project appears and is selected', (await project(name))?.instructions === '用中文回复。')

  // Layout: the conversation is the page, with a box to write in; the overview sits beside it.
  check('a project opens on its conversation, with a box to write in', await page.locator('.dshp-chat').count() === 1 && await page.locator('.dshp-chat-composer textarea').count() === 1)
  check('the overview is open beside the conversation', await page.locator('.dshp-side.dshp-overview').count() === 1)
  const boxes = await page.evaluate(() => ['.dshp-chat', '.dshp-side', '.dshp-chat-composer'].map((selector) => { const box = document.querySelector(selector).getBoundingClientRect(); return [box.left, box.right, box.top, box.bottom] }))
  check('conversation and side panel sit next to each other and fill the height', boxes[0][1] <= boxes[1][0] + 1 && boxes[1][3] > 800 && boxes[2][3] > 800, JSON.stringify(boxes))
  await page.locator('.dshp-side .dshp-iconbutton[aria-label=关闭]').click()
  check('the side panel closes, leaving the conversation', await page.locator('.dshp-side').count() === 0 && await page.locator('.dshp-chat').isVisible())
  // The box to write in: Shift+Enter breaks the line and keeps the text.
  await page.locator('.dshp-chat-composer textarea').fill('第一行')
  await page.locator('.dshp-chat-composer textarea').press('Shift+Enter')
  await page.locator('.dshp-chat-composer textarea').pressSequentially('第二行')
  check('Shift+Enter breaks the line without sending', await page.locator('.dshp-chat-composer textarea').inputValue() === '第一行\n第二行' && (await project(name)).chat === 0)
  await page.locator('.dshp-chat-composer textarea').fill('')
  await shot('empty')
  // A narrow window has room for one column: the conversation first, a panel in its place while it is open.
  await page.setViewportSize({ width: 900, height: 800 })
  // Opening and cancelling the new-project form shows the project afresh, as arriving at it in this window would.
  await page.locator('.dshp-rail-head button').click()
  await page.locator('.dshp-newproject button[type=button]').click()
  await page.locator('.dshp-chat').waitFor()
  check('a narrow window opens on the conversation alone', await page.locator('.dshp-side').count() === 0 && await page.locator('.dshp-chat-composer').isVisible())
  await view('overview')
  check('there a panel takes the conversation\'s place until it is closed', !(await page.locator('.dshp-chat').isVisible()) && await page.locator('.dshp-side').isVisible())
  await page.locator('.dshp-side .dshp-iconbutton[aria-label=关闭]').click()
  check('closing it brings the conversation back', await page.locator('.dshp-chat').isVisible())
  await page.setViewportSize({ width: 1440, height: 900 })

  // Library: upload two files through the picker, download both, delete one.
  await view('library')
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
  await view('memory')
  await page.locator('.dshp-newdoc').click()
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
  await view('settings')
  const renamed = `${name} 改名`
  check('a project made with its own folder isolates threads by default', (await project(name)).isolation === true)
  await page.locator('.dshp-settings input[type=checkbox]').uncheck()
  await page.locator('.dshp-settings input.dshp-input').fill(renamed)
  await page.locator('.dshp-settings textarea').fill('回答要简短。')
  await page.locator('.dshp-settings-save').click()
  const after = await until(() => project(renamed))
  check('name and instructions are saved', after?.instructions === '回答要简短。')
  check('thread isolation can be switched off', after?.isolation === false)
  check('the rail shows the new name', await until(async () => await page.locator('.dshp-project', { hasText: renamed }).count() === 1))
  await shot('settings')
  await page.locator('.dshp-danger .dshp-button-danger').click()
  check('delete asks for confirmation first', (await project(renamed)) !== undefined && await page.locator('.dshp-danger .dshp-button-danger').count() === 1)
  await shot('delete-confirm')
  await page.locator('.dshp-danger .dshp-button-danger').click()
  await page.locator('.dshp-project', { hasText: renamed }).waitFor({ state: 'detached' })
  check('deleted project is gone from the panel and the Host', (await project(renamed)) === undefined)
  check('its files are no longer served', (await api('GET', `/projects/${id}/files`)).status === 404)
  check('no page errors', errors.length === 0, errors.join(' | '))
  await context.close()
}

async function en() {
  console.log('\n# English locale (en-US)')
  const { context, page, errors, api, project, create, view, shot } = await open('en-US')
  check('panel title is English', (await page.locator('.dshp-title').innerText()) === 'Projects')
  const name = `E2E English ${Date.now()}`
  const id = await create(name)
  await api('PUT', `/projects/${id}/files/raw?path=a.txt`, {})
  const seen = []
  for (const panel of ['overview', 'library', 'memory', 'settings']) {
    await view(panel)
    await page.waitForTimeout(400)
    const main = await page.locator('.dshp-main').innerText()
    const hints = await page.locator('.dshp-main [placeholder], .dshp-main [aria-label], .dshp-main [title]').evaluateAll(nodes => nodes.flatMap(node => [node.getAttribute('placeholder'), node.getAttribute('aria-label'), node.getAttribute('title')]).filter(Boolean))
    seen.push(`${main}\n${hints.join('\n')}`)
    await shot(`en-${panel}`)
  }
  check('no Chinese text on any panel', seen.every(text => !CJK.test(text)), seen.find(text => CJK.test(text))?.slice(0, 200))
  const views = await page.locator('.dshp-view-label').allInnerTexts()
  check('panel names are English', views[0] === 'Overview' && views[1] === 'Library' && views[2] === 'Memory', views.join(','))
  check('no raw locale keys leak', seen.every(text => !/dsh\.projects\.|\b(thread|group|state|form|files|memory|settings|chat|side|decision|waiting)\.[a-z]+\b/.test(text.replaceAll(name, '').replace(/\S*a\.txt|\S+\.md\b/g, ''))), seen.map(text => text.match(/\b(thread|group|state|form|files|memory|settings|chat|side|decision|waiting)\.[a-z]+\b/)?.[0]).filter(Boolean).join(','))
  if (!keep) await api('DELETE', `/projects/${id}`)
  check('no page errors', errors.length === 0, errors.join(' | '))
  await context.close()
  return project
}

async function threads() {
  console.log('\n# Threads with a real model (zh-CN)')
  const { context, page, errors, api, project, create, view, shot, until } = await open('zh-CN')
  const name = `E2E 线程 ${Date.now()}`
  const id = await create(name, '用中文回复。')
  const thread = async handle => (await project(name)).threads.find(candidate => candidate.id === handle)
  /** The thread's page, open beside the conversation. */
  const panel = page.locator('.dshp-side.dshp-thread')
  const act = label => panel.getByRole('button', { name: label, exact: true })
  /** Which group of the overview lists the thread. */
  const group = async (title) => {
    await view('overview')
    const section = page.locator('.dshp-group', { has: page.locator('.dshp-threadrow', { hasText: title }) })
    if (await section.count() === 1) return section.getAttribute('data-group')
    // Resolved threads are folded away; their group only shows a count until it is opened.
    await page.locator('.dshp-group[data-group=resolved] .dshp-group-fold').click()
    return page.locator('.dshp-group', { has: page.locator('.dshp-threadrow', { hasText: title }) }).getAttribute('data-group')
  }
  const openThread = async (title) => {
    await group(title)
    await page.locator('.dshp-threadrow', { hasText: title }).click()
    await panel.locator('.dshp-thread-title', { hasText: title }).waitFor()
  }
  const start = async (title, brief) => {
    await view('overview')
    await page.locator('.dshp-newthread-open').click()
    await page.locator('.dshp-newthread input.dshp-input').fill(title)
    await page.locator('.dshp-newthread textarea').fill(brief)
    await page.locator('.dshp-newthread .dshp-button-primary').click()
    await panel.locator('.dshp-thread-title', { hasText: title }).waitFor()
  }
  const settled = handle => until(async () => {
    const now = await thread(handle)
    return now !== undefined && !now.running && now.state !== 'working' ? now : undefined
  }, 240_000)

  // 1. A thread started from the panel works, shows a checklist, delivers a file and reports.
  await start('写一份说明', '先用 project_checklist 列出两步。然后在工作目录创建 notes.md，内容是一行“第一版”。用 project_file_save 把它存入共享文件夹，最后用 project_report 汇报 review_ready，并在 files 里列出 notes.md。')
  check('starting a thread opens it beside the conversation', await panel.count() === 1 && await page.locator('.dshp-chat').isVisible())
  check('the thread shows as a card in the conversation from the start', await until(async () => await page.locator('.dshp-threadcard[data-thread=t1]', { hasText: '写一份说明' }).count() === 1))
  await shot('thread-working')
  const first = await settled('t1')
  check('thread reports review_ready', first?.state === 'review_ready', JSON.stringify(first?.state))
  check('thread posted a checklist', (first?.checklist.length ?? 0) >= 2)
  check('report names the delivered file', JSON.stringify(first?.files) === '["notes.md"]', JSON.stringify(first?.files))
  await panel.locator('.dshp-line-report .dshp-output').waitFor()
  check('the thread page shows its brief, checklist and report', await panel.locator('.dshp-line-brief').count() === 1 && await panel.locator('.dshp-check').count() >= 2 && await panel.locator('.dshp-line-report').count() === 1)
  const delivered = await download(page, panel.locator('.dshp-line-report .dshp-output'))
  check('delivered file downloads from the thread page', delivered.name === 'notes.md' && delivered.data.toString().includes('第一版'), delivered.data.toString().slice(0, 80))
  check('the card in the conversation follows the thread\'s state', await until(async () => (await page.locator('.dshp-threadcard[data-thread=t1]').innerText()).includes('待审阅')))
  check('the conversation offers the delivered file once, under the thread\'s card', await page.locator('.dshp-chat .dshp-output').count() === 1 && await page.locator('.dshp-chat-update', { hasText: '写一份说明' }).count() === 1)
  const fromChat = await download(page, page.locator('.dshp-chat .dshp-output'))
  check('delivered file downloads from the conversation', fromChat.name === 'notes.md')
  check('thread is listed under "ready for review"', await group('写一份说明') === 'review')
  check('the project counts it as waiting for the person', await page.locator('.dshp-project-active .dshp-count-attention').innerText() === '1')
  await shot('thread-review-ready')

  // 1b. The thread worked on its own branch; merging it from its page lands the work in the project.
  check('thread worked on a branch of its own that is not merged yet', first?.branch !== undefined && first.unmerged === true, `${first?.branch} ${first?.unmerged}`)
  await openThread('写一份说明')
  await act('合并').click()
  check('merging from the thread page marks the thread merged', await until(async () => (await thread('t1')).merged === true))
  check('the merge button goes away once merged', await until(async () => await act('合并').count() === 0))

  // 2. Rename from the thread page.
  await panel.locator('.dshp-thread-rename-open').click()
  await panel.locator('.dshp-thread-rename').fill('写项目说明')
  await panel.locator('.dshp-thread-rename').press('Enter')
  await panel.locator('.dshp-thread-title', { hasText: '写项目说明' }).waitFor()
  check('thread is renamed, on its page and on its card', (await thread('t1')).title === '写项目说明' && await until(async () => (await page.locator('.dshp-threadcard[data-thread=t1]').innerText()).includes('写项目说明')))

  // 3. Set aside with a reminder, then cancel it.
  await act('稍后提醒').click()
  await act('3 天后').click()
  await panel.locator('.dshp-badge-snoozed').waitFor()
  check('reminder moves the thread to "reminder set"', await group('写项目说明') === 'snoozed' && (await thread('t1')).snoozed === true)
  check('a thread set aside no longer counts as needing you', await page.locator('.dshp-project-active .dshp-count-attention').count() === 0)
  await shot('thread-snoozed')
  await openThread('写项目说明')
  await act('取消提醒').click()
  await panel.locator('.dshp-badge-snoozed').waitFor({ state: 'detached' })
  check('cancelling the reminder brings it back', await group('写项目说明') === 'review')

  // 4. Resolve, then reply: a message reopens the thread and it reports again.
  await openThread('写项目说明')
  await act('标记为已解决').click()
  await until(async () => (await thread('t1')).resolved)
  check('resolved thread moves to "resolved", folded away', await until(async () => await page.locator('.dshp-group[data-group=resolved]').count() === 0) || await group('写项目说明') === 'resolved')
  await openThread('写项目说明')
  await panel.locator('.dshp-thread-composer textarea').fill('在 notes.md 末尾再加一行“第二版”，重新存入共享文件夹，然后汇报 done，files 里仍然列出 notes.md。')
  await panel.locator('.dshp-thread-composer textarea').press('Enter')
  const reopened = await until(async () => { const now = await thread('t1'); return !now.resolved && (now.running || now.state === 'working') })
  check('a reply reopens the thread and it works again', reopened)
  check('the reply shows on the thread page as the person\'s message', await until(async () => await panel.locator('.dshp-line-user', { hasText: '第二版' }).count() === 1) && await panel.locator('.dshp-thread-composer textarea').inputValue() === '')
  const second = await settled('t1')
  check('thread reports again after the reply', second?.state === 'done' && second.reports.length === 2, `${second?.state} ${second?.reports.length}`)
  check('the thread page shows both reports around the reply', await until(async () => await panel.locator('.dshp-line-report').count() === 2))
  const again = await download(page, panel.locator('.dshp-line-report .dshp-output').last())
  check('the shared file carries the follow-up change', again.data.toString().includes('第二版'), again.data.toString().slice(0, 80))
  check('new work after a merge shows as not merged again', (await thread('t1')).unmerged === true)
  check('a done thread is listed under "done"', await group('写项目说明') === 'done')
  check('a second delivery replaces the first in the conversation instead of adding to it', await until(async () => await page.locator('.dshp-chat .dshp-output').count() === 1) && await page.locator('.dshp-chat-update').count() === 1)
  await shot('thread-done')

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
    if (report === -1) check('a thread that ignored the reminder is shown as stopped and needing you', quiet.state === 'stopped' && quiet.reports.length === 0 && await group('只打个招呼') === 'attention', quiet.state)
    else check('the thread reported only after the reminder', report > reminder, `reminder=${reminder} report=${report}`)
  }

  // 6. A thread asks the person to decide: the card shows in the conversation and on the thread page,
  //    one click answers it, and the thread carries on with the pick.
  await start('选存储格式', '不要做别的事。立刻调用 project_decision：问题是“数据存成 JSON 还是 SQLite？”，两个选项，第一个 label 是“JSON”，第二个 label 是“SQLite”，各写一句后果，recommended 填 0。调用之后结束这一轮，不要调用 project_report。等收到用户的选择之后，再用 project_report 汇报 done，摘要里写明用户选了哪一个。')
  const asked = await until(async () => (await project(name)).decisions.find(decision => decision.threadId === 't3'), 180_000)
  check('the thread asked a decision with two options and a recommendation', asked?.options.length === 2 && asked.recommended === 0 && asked.answer === undefined, JSON.stringify(asked))
  await until(async () => !(await thread('t3')).running, 60_000)
  check('a thread that asks is blocked and needs the person', (await thread('t3')).state === 'blocked' && await group('选存储格式') === 'attention', (await thread('t3')).state)
  check('the overview says it waits for a decision', (await page.locator('.dshp-threadrow', { hasText: '选存储格式' }).innerText()).includes('等你决定'))
  const chatCard = page.locator('.dshp-chat-decision .dshp-decision')
  check('the decision card shows in the conversation, open, with the recommended option marked', await chatCard.count() === 1 && await page.locator('.dshp-chat-decision .dshp-decision-open').count() === 1 && (await chatCard.locator('.dshp-option').first().innerText()).includes('推荐'))
  await openThread('选存储格式')
  check('the same card shows on the thread page', await panel.locator('.dshp-decision-open').count() === 1)
  check('the question is not repeated as a report next to its card', await panel.locator('.dshp-line-report').count() === 0)
  await shot('decision-open')
  await chatCard.locator('.dshp-option').nth(1).click()
  check('one click records the pick', await until(async () => (await project(name)).decisions.find(decision => decision.id === asked.id)?.answer === 1))
  check('both cards show what was picked and take no second answer', await until(async () => await page.locator('.dshp-option-picked', { hasText: 'SQLite' }).count() === 2) && await page.locator('.dshp-decision-open').count() === 0 && await chatCard.locator('.dshp-option').first().isDisabled())
  check('a decision is answered only once', (await api('POST', `/projects/${id}/decisions/${asked.id}`, { choice: 0 })).status === 409)
  const decided = await until(async () => { const now = await thread('t3'); return now.reports.length >= 2 && !now.running && now.state !== 'working' ? now : undefined }, 240_000)
  check('the thread carried on with the pick and reported', decided?.state === 'done' && /sqlite/i.test(decided.summary), `${decided?.state} ${decided?.summary?.slice(0, 80)}`)
  check('the pick is not echoed into the conversation as something the person typed', (await api('GET', `/projects/${id}/chat`)).body.entries.every(line => !(line.role === 'user' && line.text.includes('decision card'))))
  await shot('decision-answered')

  // 7. The coordinator starts a thread; that thread reads and messages another thread; the coordinator resolves it.
  const before = (await api('GET', `/projects/${id}/chat`)).body.total
  await page.locator('.dshp-chat-composer textarea').fill('请开一个新线程，标题“核对说明线程”。让它用 project_thread_read 读取线程 t1 的汇报，再用 project_thread_message 给 t1 发一条消息：“收到，无需修改，请直接再次汇报 done。” 然后它自己汇报 done。等它汇报 done 之后，你用 project_thread_resolve 把这个新线程标记为已解决，并用 project_thread_rename 把它改名为“核对完成”。')
  await page.locator('.dshp-chat-composer textarea').press('Enter')
  check('Enter sends, and what the person wrote shows in the conversation', await until(async () => await page.locator('.dshp-chat-user', { hasText: '核对说明线程' }).count() === 1) && await page.locator('.dshp-chat-composer textarea').inputValue() === '')
  const fourth = await until(async () => { const now = await thread('t4'); return now?.resolved === true && now.title === '核对完成' ? now : undefined }, 300_000)
  const t4 = fourth || await thread('t4')
  check('coordinator started a thread', t4 !== undefined && t4.startedBy === 'coordinator')
  check('that thread reported done', t4?.reports.at(-1)?.state === 'done', JSON.stringify(t4?.reports.at(-1)))
  check('coordinator resolved and renamed it', t4?.resolved === true && t4?.title === '核对完成', `${t4?.resolved} ${t4?.title}`)
  const t1 = await until(async () => { const now = await thread('t1'); return now.reports.length >= 3 && !now.running ? now : undefined }, 180_000)
  check('thread-to-thread message reached t1 and it reported again', t1 !== undefined && t1 !== false, `reports=${(await thread('t1')).reports.length}`)
  check('t1 keeps the message it got from the other thread', (await thread('t1')).notes?.some(note => note.from === 'thread' && note.fromThread === 't4') === true, JSON.stringify((await thread('t1')).notes?.map(note => [note.from, note.fromThread])))
  // The conversation holds the whole exchange: the person's message, the thread's start and report, the coordinator's answer.
  const said = await until(async () => {
    const lines = (await api('GET', `/projects/${id}/chat?after=${before}`)).body.entries
    return lines.some(line => line.role === 'coordinator') && !(await project(name)).coordinator.running ? lines : undefined
  }, 120_000) || []
  check('the conversation recorded the person, the thread\'s start and report, and the coordinator', said[0]?.role === 'user' && said.some(line => line.kind === 'started' && line.threadId === 't4') && said.some(line => line.role === 'thread' && line.threadId === 't4' && line.state === 'done') && said.at(-1)?.role === 'coordinator', JSON.stringify(said.map(line => [line.role, line.kind, line.threadId, line.text.slice(0, 40)])))
  check('the coordinator\'s answer shows in the conversation', await until(async () => await page.locator('.dshp-chat-coordinator').count() >= 1))
  check('the coordinator\'s thread shows as one card, under what the person asked', await page.locator('.dshp-threadcard[data-thread=t4]').count() === 1 && await page.locator('.dshp-chat-user', { hasText: '核对说明线程' }).evaluate(node => (node.compareDocumentPosition(document.querySelector('.dshp-threadcard[data-thread=t4]')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0))
  check('each thread has exactly one card in the conversation', await page.locator('.dshp-threadcard').count() === 4)
  await shot('chat-final')
  await page.locator('.dshp-threadcard[data-thread=t4] .dshp-threadcard-main').click()
  check('clicking a card opens that thread beside the conversation', await until(async () => await panel.locator('.dshp-thread-title', { hasText: '核对完成' }).count() === 1) && await page.locator('.dshp-chat').isVisible())
  await shot('threads-final')
  // 8. Messages sent one right after another: each shows at once and reaches the coordinator at once, also in
  //    the middle of its turn, so a follow-up changes the work it belongs to instead of waiting behind it.
  const mark = (await api('GET', `/projects/${id}/chat`)).body.total
  const count8 = (await project(name)).threads.length
  const burst = ['开一个线程，标题“连发一”：让它只汇报 done，摘要写一句话，不做别的。', '补充刚才那件事：摘要里必须带上“蓝色”两个字。', '再补充：摘要里还要带上“七号”两个字。不要为补充另开线程。']
  const box = page.locator('.dshp-chat-composer textarea')
  for (const message of burst) {
    await box.fill(message)
    await box.press('Enter')
    check('the box empties the moment a message is sent', await box.inputValue() === '')
  }
  const settledLines = async () => (await Promise.all(burst.map(message => page.locator('.dshp-chat-user .dshp-bubble', { hasText: message }).count()))).reduce((sum, count) => sum + count, 0)
  const shown8 = async () => await settledLines() + await page.locator('.dshp-chat-sending').count()
  check('all three show at once', await until(async () => await shown8() === 3, 1500), `shown8=${await shown8()}`)
  const taken8 = await until(async () => (await api('GET', `/projects/${id}/chat?after=${mark}`)).body.entries.filter(line => line.role === 'user').length === 3, 5000)
  check('all three reach the coordinator without waiting for its turn to end', taken8 === true && (await project(name)).coordinator.running)
  await shot('chat-burst')
  const quiet8 = async () => {
    const now = await project(name)
    return !now.coordinator.running && now.threads.every(entry => !entry.running) ? now : undefined
  }
  const after8 = await until(async () => { const now = await quiet8(); return now !== undefined && now.threads.length > count8 && now.threads.at(-1).state === 'done' ? now : undefined }, 300_000)
  const lines8 = (await api('GET', `/projects/${id}/chat?after=${mark}`)).body.entries
  const said8 = lines8.filter(line => line.role === 'user').map(line => burst.indexOf(line.text))
  check('messages keep the order they were sent in', said8.join() === '0,1,2', said8.join())
  check('the follow-ups did not start threads of their own', after8 !== undefined && after8.threads.length === count8 + 1, `threads=${after8?.threads.length} count8=${count8}`)
  const made8 = after8?.threads.at(-1)
  check('both follow-ups changed the thread\'s result', made8 !== undefined && made8.summary.includes('蓝色') && made8.summary.includes('七号'), made8?.summary)
  check('nothing is left marked as on its way', await until(async () => await page.locator('.dshp-chat-sending').count() === 0) && await settledLines() === 3)
  // 9. A follow-up for a thread that is already at work is passed on to it, shows in the conversation as a line
  //    that points at the thread, and changes what the thread delivers.
  const mark9 = (await api('GET', `/projects/${id}/chat`)).body.total
  await box.fill('开一个线程，标题“慢工”：让它先用 shell 执行 sleep 45，等命令结束后汇报 done，摘要只写“甲”。')
  await box.press('Enter')
  const slow = await until(async () => { const now = await project(name); const last = now.threads.at(-1); return now.threads.length === count8 + 2 && last.running && !now.coordinator.running ? last : undefined }, 120_000)
  check('a thread is at work when the follow-up is sent', slow !== undefined)
  await box.fill('给“慢工”补充：摘要不要写“甲”了，改成只写“乙”。')
  await box.press('Enter')
  const routed = await until(async () => (await api('GET', `/projects/${id}/chat?after=${mark9}`)).body.entries.find(line => line.kind === 'routed'), 120_000)
  check('the coordinator passed the follow-up on to the thread that is doing the work', routed !== undefined && routed.threadId === slow?.id, JSON.stringify(routed))
  check('the conversation shows what was passed on, pointing at the thread', await until(async () => await page.locator(`.dshp-chat-routed[data-thread="${slow?.id}"]`).count() >= 1))
  await shot('chat-routed')
  const done9 = await until(async () => { const now = await quiet8(); const last = now?.threads.find(entry => entry.id === slow?.id); return last !== undefined && last.state === 'done' ? now : undefined }, 300_000)
  const redirected = done9?.threads.find(entry => entry.id === slow?.id)
  check('the thread changed course', redirected !== undefined && redirected.summary.includes('乙') && !redirected.summary.includes('甲'), redirected?.summary)
  check('no second thread was started for the follow-up', done9 !== undefined && done9.threads.length === count8 + 2)
  await page.locator(`.dshp-chat-routed[data-thread="${slow?.id}"] .dshp-update`).first().click()
  check('the thread\'s page lists the follow-up it was sent', await until(async () => await panel.getByText('乙').count() >= 1))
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
