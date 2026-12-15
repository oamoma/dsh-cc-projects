/** The Projects panel: project list, and for one project its threads, memory, files and instructions. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError, type Api, type ChatEntry, type FileEntry, type ProjectView, type ThreadState, type ThreadView, type Waiting } from './api.ts'
import type { LocaleKey } from './locales.ts'

export interface ProjectsPageProps {
  readonly t: (key: LocaleKey) => string
  readonly api: Api
  /** Show a dsh Session in the conversation area. */
  readonly openSession: (sessionId: string) => void
}

type T = ProjectsPageProps['t']
type Tab = 'chat' | 'threads' | 'memory' | 'files' | 'settings'
type Run = (work: () => Promise<void>) => Promise<boolean>

const POLL_MS = 2000

function useProjects(api: Api, onError: (message: string) => void) {
  const [projects, setProjects] = useState<readonly ProjectView[] | undefined>(undefined)
  const [stamp, setStamp] = useState('')
  const revision = useRef<string | undefined>(undefined)
  const refresh = useCallback(async () => {
    try {
      const next = await api.state(revision.current)
      if (next.projects !== undefined) {
        revision.current = next.revision
        setProjects(next.projects)
        setStamp(next.revision)
      }
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }, [api, onError])
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => { if (!document.hidden) void refresh() }, POLL_MS)
    return () => { clearInterval(timer) }
  }, [refresh])
  return { projects, refresh, stamp }
}

function relativeTime(at: number, t: T): string {
  const seconds = Math.round((at - Date.now()) / 1000)
  if (Math.abs(seconds) < 45) return t('time.now')
  const format = new Intl.RelativeTimeFormat(document.documentElement.lang || navigator.language, { numeric: 'auto' })
  const minutes = Math.round(seconds / 60)
  if (Math.abs(minutes) < 60) return format.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (Math.abs(hours) < 24) return format.format(hours, 'hour')
  return format.format(Math.round(hours / 24), 'day')
}

const baseName = (path: string): string => path.split('/').at(-1) ?? path

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

/** A thread needs the person when it says so, when it stopped silently, or when its session waits on an approval or answer. */
const needsAttention = (thread: ThreadView): boolean => !thread.snoozed && (
  thread.waiting !== null || thread.state === 'blocked' || thread.state === 'review_ready' || thread.state === 'failed' || thread.state === 'stopped')

const REMIND_DAYS = [1, 3, 7] as const

function StateBadge({ state, running, waiting, t }: { state: ThreadState; running: boolean; waiting: Waiting; t: T }) {
  if (waiting !== null) return <span className="dshp-badge dshp-badge-blocked">{t(`waiting.${waiting}`)}</span>
  return (
    <span className={`dshp-badge dshp-badge-${state}`}>
      {running ? <span className="dshp-pulse" aria-hidden="true" /> : null}
      {t(`state.${state}`)}
    </span>
  )
}

const chatTitle = (project: ProjectView, t: T): string => `${project.name} · ${t('chat.name')}`

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="dshp-field">
      <span className="dshp-field-label">{label}</span>
      {children}
    </label>
  )
}

function NewProjectForm({ t, api, run, onDone }: { t: T; api: Api; run: Run; onDone: (id?: string) => void }) {
  const [name, setName] = useState('')
  const [cwd, setCwd] = useState('')
  const [instructions, setInstructions] = useState('')
  const submit = (): void => {
    void run(async () => {
      const created = await api.createProject({ name, cwd: cwd.trim() === '' ? undefined : cwd, instructions })
      onDone(created.project.id)
    })
  }
  return (
    <form className="dshp-card dshp-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
      <Field label={t('form.name')}>
        <input className="dshp-input" autoFocus value={name} placeholder={t('form.name.placeholder')} onChange={(event) => { setName(event.target.value) }} />
      </Field>
      <Field label={t('form.cwd')}>
        <input className="dshp-input dshp-mono" value={cwd} placeholder={t('form.cwd.placeholder')} onChange={(event) => { setCwd(event.target.value) }} />
      </Field>
      <Field label={t('form.instructions')}>
        <textarea className="dshp-input" rows={4} value={instructions} placeholder={t('form.instructions.placeholder')} onChange={(event) => { setInstructions(event.target.value) }} />
      </Field>
      <div className="dshp-row dshp-row-end">
        <button type="button" className="dshp-button" onClick={() => { onDone() }}>{t('form.cancel')}</button>
        <button type="submit" className="dshp-button dshp-button-primary" disabled={name.trim() === ''}>{t('form.create')}</button>
      </div>
    </form>
  )
}

function ThreadCard({ project, thread, t, api, run, openSession }: {
  project: ProjectView; thread: ThreadView; t: T; api: Api; run: Run; openSession: (id: string) => void
}) {
  const [replying, setReplying] = useState(false)
  const [reply, setReply] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(thread.title)
  const [snoozing, setSnoozing] = useState(false)
  // Resolved threads are put away: one line each until the person opens one.
  const [open, setOpen] = useState(!thread.resolved)
  const [full, setFull] = useState(false)
  const update = (patch: Parameters<Api['updateThread']>[2]): Promise<boolean> =>
    run(() => api.updateThread(project.id, thread.id, patch).then(() => undefined))
  const completed = thread.checklist.filter(item => item.status === 'completed').length
  const send = (): void => {
    void run(async () => {
      await api.updateThread(project.id, thread.id, { message: reply })
      setReply('')
      setReplying(false)
    })
  }
  return (
    <article className={open ? 'dshp-card dshp-thread' : 'dshp-card dshp-thread dshp-thread-closed'}>
      <header className="dshp-thread-head">
        <button type="button" className="dshp-fold" aria-expanded={open} aria-label={t(open ? 'thread.collapse' : 'thread.expand')} onClick={() => { setOpen(!open) }}>{open ? '▾' : '▸'}</button>
        <StateBadge state={thread.state} running={thread.running} waiting={thread.waiting} t={t} />
        {renaming ? (
          <form className="dshp-grow" onSubmit={(event) => { event.preventDefault(); void update({ title }).then((ok) => { if (ok) setRenaming(false) }) }}>
            <input
              className="dshp-input" autoFocus value={title} aria-label={t('thread.title')}
              onChange={(event) => { setTitle(event.target.value) }}
              onKeyDown={(event) => { if (event.key === 'Escape') setRenaming(false) }}
              onBlur={() => { setRenaming(false) }}
            />
          </form>
        ) : (
          <h4 className="dshp-thread-title" title={t('thread.rename')} onDoubleClick={() => { setTitle(thread.title); setRenaming(true) }}>{thread.title}</h4>
        )}
        {thread.merged ? <span className="dshp-badge dshp-badge-done">{t('thread.merged')}</span> : null}
        {thread.snoozed && thread.remindAt !== undefined ? (
          <span className="dshp-badge dshp-badge-snoozed">{t('thread.snoozed')} · {relativeTime(thread.remindAt, t)}</span>
        ) : null}
        <span className="dshp-meta">{thread.id} · {t(thread.startedBy === 'coordinator' ? 'thread.by.coordinator' : 'thread.by.user')} · {relativeTime(thread.updatedAt, t)}</span>
      </header>
      {open ? (<>
      <p
        className={`dshp-summary${thread.summary === '' ? ' dshp-muted' : ''}${full ? '' : ' dshp-clamp'}`}
        title={full ? undefined : t('thread.expand')}
        onClick={() => { setFull(!full) }}
      >
        {thread.summary === '' ? t('thread.nosummary') : thread.summary}
      </p>
      {thread.files !== undefined && thread.files.length > 0 ? (
        <ul className="dshp-outputs" aria-label={t('thread.files')}>
          {thread.files.map(path => (
            <li key={path}><a className="dshp-output dshp-mono" href={api.fileUrl(project.id, path)} download={baseName(path)}>{path}</a></li>
          ))}
        </ul>
      ) : null}
      {thread.branch === undefined ? null : (
        <p className="dshp-meta">
          {t('thread.branch')} <code className="dshp-mono">{thread.branch}</code>
          {thread.unmerged ? ` · ${t('thread.unmerged')}` : ''}
        </p>
      )}
      {thread.checklist.length > 0 ? (
        <div className="dshp-checklist">
          <div className="dshp-progress" role="progressbar" aria-valuemin={0} aria-valuemax={thread.checklist.length} aria-valuenow={completed}>
            <span style={{ width: `${(completed / thread.checklist.length) * 100}%` }} />
          </div>
          <ul>
            {thread.checklist.map((item, index) => (
              <li key={index} className={`dshp-check dshp-check-${item.status}`}>
                <span aria-hidden="true">{item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '✱' : '○'}</span>
                {item.content}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <details className="dshp-brief">
        <summary>{t('thread.brief')}</summary>
        <p>{thread.brief}</p>
      </details>
      {replying ? (
        <div className="dshp-reply">
          <textarea className="dshp-input" rows={2} autoFocus value={reply} placeholder={t('thread.reply.placeholder')} onChange={(event) => { setReply(event.target.value) }} />
          <div className="dshp-row dshp-row-end">
            <button type="button" className="dshp-button" onClick={() => { setReplying(false) }}>{t('form.cancel')}</button>
            <button type="button" className="dshp-button dshp-button-primary" disabled={reply.trim() === ''} onClick={send}>{t('thread.reply.send')}</button>
          </div>
        </div>
      ) : (
        <footer className="dshp-row">
          <button type="button" className="dshp-button" onClick={() => { openSession(thread.sessionId) }}>{t('thread.open')}</button>
          {thread.running ? (
            <button type="button" className="dshp-button" onClick={() => { void update({ stop: true }) }}>{t('thread.stop')}</button>
          ) : null}
          {thread.state === 'stopped' ? (
            <button type="button" className="dshp-button dshp-button-primary" onClick={() => { void update({ message: t('thread.resume.message') }) }}>{t('thread.resume')}</button>
          ) : null}
          {thread.unmerged && !thread.running ? (
            <button
              type="button" className="dshp-button dshp-button-primary"
              onClick={() => { void run(async () => { if ((await api.updateThread(project.id, thread.id, { merge: true })).conflict !== undefined) throw new ApiError(t('thread.merge.conflict')) }) }}
            >
              {t('thread.merge')}
            </button>
          ) : null}
          <button type="button" className="dshp-button" onClick={() => { setReplying(true) }}>{t('thread.reply')}</button>
          <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { setTitle(thread.title); setRenaming(true) }}>{t('thread.rename')}</button>
          <span className="dshp-grow" />
          {thread.resolved ? null : thread.snoozed ? (
            <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { void update({ remindDays: 0 }) }}>{t('thread.unsnooze')}</button>
          ) : snoozing ? (
            <span className="dshp-row" role="group" aria-label={t('thread.snooze')}>
              {REMIND_DAYS.map(days => (
                <button key={days} type="button" className="dshp-button" onClick={() => { void update({ remindDays: days }).then(() => { setSnoozing(false) }) }}>
                  {t(`thread.snooze.${days}`)}
                </button>
              ))}
              <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { setSnoozing(false) }}>{t('form.cancel')}</button>
            </span>
          ) : (
            <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { setSnoozing(true) }}>{t('thread.snooze')}</button>
          )}
          <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { void update({ resolved: !thread.resolved }) }}>
            {t(thread.resolved ? 'thread.reopen' : 'thread.resolve')}
          </button>
        </footer>
      )}
      </>) : null}
    </article>
  )
}

/** Inline marks of the small Markdown subset the conversation shows: `code`, **bold** and [links](…). */
function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/).map((part, index) => {
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return <code key={index} className="dshp-code">{part.slice(1, -1)}</code>
    if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{inline(part.slice(2, -2))}</strong>
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part)
    if (link === null) return part
    // Only web addresses become links; a path on the machine is shown by its label.
    return /^https?:\/\//.test(link[2] ?? '')
      ? <a key={index} className="dshp-link" href={link[2]} target="_blank" rel="noreferrer noopener">{link[1]}</a>
      : <code key={index} className="dshp-code">{link[1]}</code>
  })
}

/** Headings, lists, code fences and paragraphs; anything else stays as written. Builds elements only, never HTML. */
function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  const lines = text.split('\n')
  let paragraph: string[] = []
  let items: { ordered: boolean; rows: string[] } | undefined
  const flush = (): void => {
    if (paragraph.length > 0) blocks.push(<p key={blocks.length}>{inline(paragraph.join('\n'))}</p>)
    paragraph = []
    if (items !== undefined) {
      const rows = items.rows.map((row, index) => <li key={index}>{inline(row)}</li>)
      blocks.push(items.ordered ? <ol key={blocks.length}>{rows}</ol> : <ul key={blocks.length}>{rows}</ul>)
    }
    items = undefined
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trimStart().startsWith('```')) {
      flush()
      const code: string[] = []
      for (index += 1; index < lines.length && !(lines[index] ?? '').trimStart().startsWith('```'); index += 1) code.push(lines[index] ?? '')
      blocks.push(<pre key={blocks.length} className="dshp-pre">{code.join('\n')}</pre>)
      continue
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    const item = /^\s*(?:([-*])|(\d+)[.)])\s+(.*)$/.exec(line)
    if (heading !== null) {
      flush()
      blocks.push(<p key={blocks.length} className="dshp-md-heading">{inline(heading[2] ?? '')}</p>)
    } else if (item !== null) {
      const ordered = item[2] !== undefined
      if (paragraph.length > 0 || (items !== undefined && items.ordered !== ordered)) flush()
      items ??= { ordered, rows: [] }
      items.rows.push(item[3] ?? '')
    } else if (line.trim() === '') {
      flush()
    } else {
      if (items !== undefined) flush()
      paragraph.push(line)
    }
  }
  flush()
  return <div className="dshp-md">{blocks}</div>
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function ChatLine({ project, entry, t, api, showThread }: { project: ProjectView; entry: ChatEntry; t: T; api: Api; showThread: () => void }) {
  const [full, setFull] = useState(false)
  if (entry.role === 'user') {
    return (
      <div className="dshp-chat-line dshp-chat-user">
        <div className="dshp-chat-bubble">{entry.text}</div>
        <span className="dshp-meta">{clock(entry.at)}</span>
      </div>
    )
  }
  if (entry.role === 'coordinator') {
    return (
      <div className="dshp-chat-line dshp-chat-coordinator">
        <span className="dshp-meta">{t('chat.coordinator')} · {clock(entry.at)}</span>
        <Markdown text={entry.text} />
      </div>
    )
  }
  const long = entry.text.length > 280 || entry.text.split('\n').length > 4
  return (
    <div className="dshp-chat-line dshp-chat-thread">
      <div className="dshp-row">
        {entry.state === undefined ? null : <span className={`dshp-badge dshp-badge-${entry.state}`}>{t(`state.${entry.state}`)}</span>}
        <strong className="dshp-chat-thread-title">{entry.threadTitle ?? entry.threadId}</strong>
        <span className="dshp-meta dshp-grow">{entry.threadId}{entry.state === undefined ? ` · ${t('chat.thread.said')}` : ''} · {clock(entry.at)}</span>
        <button type="button" className="dshp-button dshp-button-quiet dshp-chat-view" onClick={showThread}>{t('chat.thread.view')}</button>
      </div>
      <p className={full || !long ? 'dshp-summary' : 'dshp-summary dshp-clamp'}>{entry.text}</p>
      {long ? <button type="button" className="dshp-button dshp-button-quiet dshp-chat-more" onClick={() => { setFull(!full) }}>{t(full ? 'chat.less' : 'chat.more')}</button> : null}
      {entry.files === undefined ? null : (
        <ul className="dshp-outputs">
          {entry.files.map(path => <li key={path}><a className="dshp-output dshp-mono" href={api.fileUrl(project.id, path)} download={baseName(path)}>{path}</a></li>)}
        </ul>
      )}
    </div>
  )
}

/** The project conversation: the person and the coordinator, with each thread's reports in between. */
function ChatTab({ project, t, api, run, openSession, showThreads }: {
  project: ProjectView; t: T; api: Api; run: Run; openSession: (id: string) => void; showThreads: () => void
}) {
  const [entries, setEntries] = useState<readonly ChatEntry[]>([])
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const loaded = useRef(0)
  const lines = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    void api.chat(project.id, loaded.current).then((result) => {
      if (!live || result.entries.length === 0) return
      loaded.current = result.entries[result.entries.length - 1]?.seq ?? loaded.current
      setEntries(known => [...known, ...result.entries.filter(entry => !known.some(seen => seen.seq === entry.seq))])
    }).catch(() => undefined)
    return () => { live = false }
  }, [api, project.id, project.chat])
  const coordinator = project.coordinator
  // Follow the conversation: new lines come in at the bottom.
  useEffect(() => { if (lines.current !== null) lines.current.scrollTop = lines.current.scrollHeight }, [entries.length, coordinator?.running, coordinator?.waiting])
  const send = (): void => {
    if (message.trim() === '' || sending) return
    setSending(true)
    void run(async () => {
      await api.coordinator(project.id, chatTitle(project, t), message)
      setMessage('')
    }).finally(() => { setSending(false) })
  }
  return (
    <div className="dshp-chat">
      <div className="dshp-chat-lines" ref={lines}>
        {entries.length === 0 && coordinator?.running !== true ? <p className="dshp-muted dshp-empty-line">{t('chat.empty')}</p> : null}
        {entries.map(entry => <ChatLine key={entry.seq} project={project} entry={entry} t={t} api={api} showThread={showThreads} />)}
        {coordinator !== null && coordinator.waiting !== null ? (
          <div className="dshp-chat-status dshp-row">
            <span className="dshp-badge dshp-badge-blocked">{t(`waiting.${coordinator.waiting}`)}</span>
            <span className="dshp-grow">{t('chat.waiting')}</span>
            <button type="button" className="dshp-button" onClick={() => { openSession(coordinator.sessionId) }}>{t('chat.waiting.open')}</button>
          </div>
        ) : coordinator?.running === true ? (
          <div className="dshp-chat-status dshp-row dshp-muted"><span className="dshp-pulse" aria-hidden="true" />{t('chat.working')}</div>
        ) : null}
      </div>
      <div className="dshp-card dshp-composer dshp-chat-composer">
        <textarea
          className="dshp-input" rows={2} value={message} placeholder={t('chat.placeholder')}
          onChange={(event) => { setMessage(event.target.value) }}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); send() } }}
        />
        <div className="dshp-row">
          <span className="dshp-grow" />
          <button type="button" className="dshp-button dshp-button-primary" disabled={message.trim() === '' || sending} onClick={send}>{t('chat.send')}</button>
        </div>
      </div>
    </div>
  )
}

function ThreadsTab({ project, t, api, run, openSession }: { project: ProjectView; t: T; api: Api; run: Run; openSession: (id: string) => void }) {
  const [creating, setCreating] = useState(false)
  const [brief, setBrief] = useState('')
  const [title, setTitle] = useState('')
  const groups = useMemo(() => {
    const open = project.threads.filter(thread => !thread.resolved)
    const newest = (a: ThreadView, b: ThreadView): number => b.updatedAt - a.updatedAt
    return [
      { key: 'group.attention' as const, threads: open.filter(needsAttention).sort(newest) },
      { key: 'group.working' as const, threads: open.filter(thread => !thread.snoozed && thread.state === 'working' && !needsAttention(thread)).sort(newest) },
      { key: 'group.snoozed' as const, threads: open.filter(thread => thread.snoozed).sort(newest) },
      { key: 'group.done' as const, threads: open.filter(thread => !thread.snoozed && thread.state === 'done').sort(newest) },
      { key: 'group.resolved' as const, threads: project.threads.filter(thread => thread.resolved).sort(newest) },
    ].filter(group => group.threads.length > 0)
  }, [project.threads])
  const start = (): void => {
    void run(async () => {
      await api.startThread(project.id, { title, brief })
      setBrief('')
      setTitle('')
      setCreating(false)
    })
  }
  return (
    <div className="dshp-stack">
      {creating ? (
        <div className="dshp-card dshp-composer dshp-newthread">
          <input className="dshp-input" value={title} autoFocus placeholder={t('thread.title.placeholder')} aria-label={t('thread.title')} onChange={(event) => { setTitle(event.target.value) }} />
          <textarea className="dshp-input" rows={3} value={brief} placeholder={t('thread.brief.placeholder')} aria-label={t('thread.brief')} onChange={(event) => { setBrief(event.target.value) }} />
          <div className="dshp-row">
            <span className="dshp-grow" />
            <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { setCreating(false) }}>{t('thread.cancel')}</button>
            <button type="button" className="dshp-button dshp-button-primary" disabled={brief.trim() === '' || title.trim() === ''} onClick={start}>{t('thread.start')}</button>
          </div>
        </div>
      ) : (
        <div className="dshp-row">
          <span className="dshp-grow" />
          <button type="button" className="dshp-button dshp-newthread-open" onClick={() => { setCreating(true) }}>+ {t('thread.create')}</button>
        </div>
      )}
      {groups.length === 0 ? <p className="dshp-muted dshp-empty-line">{t('threads.empty')}</p> : null}
      {groups.map(group => (
        <section key={group.key} className="dshp-stack">
          <h3 className="dshp-group">{t(group.key)} <span className="dshp-count">{group.threads.length}</span></h3>
          {group.threads.map(thread => (
            <ThreadCard key={thread.id} project={project} thread={thread} t={t} api={api} run={run} openSession={openSession} />
          ))}
        </section>
      ))}
    </div>
  )
}

function MemoryTab({ project, t, api, run, stamp }: { project: ProjectView; t: T; api: Api; run: Run; stamp: string }) {
  const [documents, setDocuments] = useState<readonly FileEntry[]>([])
  const [selected, setSelected] = useState<string | undefined>('MEMORY.md')
  const [content, setContent] = useState('')
  const [loaded, setLoaded] = useState('')
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [saved, setSaved] = useState(false)
  const reload = useCallback(() => run(async () => { setDocuments((await api.memoryList(project.id)).documents) }), [api, project.id, run])
  // Threads write memory while this tab is open, so the list follows the Host's change counter.
  useEffect(() => { void reload() }, [reload, stamp])
  useEffect(() => {
    if (selected === undefined) return
    let current = true
    void run(async () => {
      const next = (await api.memoryRead(project.id, selected)).content
      if (!current) return
      setContent(next)
      setLoaded(next)
      setSaved(false)
    })
    return () => { current = false }
  }, [api, project.id, run, selected])
  const dirty = content !== loaded
  const add = (): void => {
    const path = newName.trim().endsWith('.md') ? newName.trim() : `${newName.trim()}.md`
    void run(async () => {
      await api.memoryWrite(project.id, path, `# ${path.replace(/\.md$/, '')}\n`)
      setAdding(false)
      setNewName('')
      await reload()
      setSelected(path)
    })
  }
  return (
    <div className="dshp-stack">
      <p className="dshp-muted">{t('memory.hint')}</p>
      <div className="dshp-split">
        <nav className="dshp-doclist">
          {documents.map(document => (
            <button
              key={document.path} type="button"
              className={document.path === selected ? 'dshp-doc dshp-doc-active' : 'dshp-doc'}
              onClick={() => { setSelected(document.path) }}
            >
              <span className="dshp-mono">{document.path}</span>
              <span className="dshp-meta">{formatBytes(document.size)}</span>
            </button>
          ))}
          {adding ? (
            <form className="dshp-row" onSubmit={(event) => { event.preventDefault(); add() }}>
              <input className="dshp-input dshp-mono" autoFocus value={newName} placeholder={t('memory.new.placeholder')} onChange={(event) => { setNewName(event.target.value) }} />
            </form>
          ) : (
            <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { setAdding(true) }}>+ {t('memory.new')}</button>
          )}
        </nav>
        {selected === undefined ? <p className="dshp-muted">{t('memory.empty')}</p> : (
          <div className="dshp-editor">
            <textarea className="dshp-input dshp-mono dshp-editor-text" value={content} spellCheck={false} onChange={(event) => { setContent(event.target.value); setSaved(false) }} />
            <div className="dshp-row dshp-row-end">
              <span className="dshp-grow dshp-muted">{saved ? t('memory.saved') : ''}</span>
              {selected === 'MEMORY.md' ? null : (
                <button
                  type="button" className="dshp-button dshp-button-danger"
                  onClick={() => { void run(async () => { await api.memoryDelete(project.id, selected); setSelected('MEMORY.md'); await reload() }) }}
                >
                  {t('memory.delete')}
                </button>
              )}
              <button
                type="button" className="dshp-button dshp-button-primary" disabled={!dirty}
                onClick={() => { void run(async () => { await api.memoryWrite(project.id, selected, content); setLoaded(content); setSaved(true); await reload() }) }}
              >
                {t('memory.save')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function FilesTab({ project, t, api, run, stamp }: { project: ProjectView; t: T; api: Api; run: Run; stamp: string }) {
  const [files, setFiles] = useState<readonly FileEntry[]>([])
  const picker = useRef<HTMLInputElement>(null)
  const reload = useCallback(() => run(async () => { setFiles((await api.filesList(project.id)).files) }), [api, project.id, run])
  useEffect(() => { void reload() }, [reload, stamp])
  const upload = (list: FileList | null): void => {
    if (list === null || list.length === 0) return
    void run(async () => {
      for (const file of Array.from(list)) await api.fileUpload(project.id, file.name, file)
      if (picker.current !== null) picker.current.value = ''
      await reload()
    })
  }
  return (
    <div className="dshp-stack">
      <div className="dshp-row">
        <p className="dshp-muted dshp-grow">{t('files.hint')} <code className="dshp-mono">{project.sharedDir}</code></p>
        <input ref={picker} type="file" multiple hidden onChange={(event) => { upload(event.target.files) }} />
        <button type="button" className="dshp-button dshp-button-primary" onClick={() => { picker.current?.click() }}>{t('files.upload')}</button>
      </div>
      {files.length === 0 ? <p className="dshp-muted dshp-empty-line">{t('files.empty')}</p> : (
        <ul className="dshp-card dshp-files">
          {files.map(file => (
            <li key={file.path} className="dshp-file">
              <span className="dshp-mono dshp-grow">{file.path}</span>
              <span className="dshp-meta">{formatBytes(file.size)} · {relativeTime(file.updatedAt, t)}</span>
              <a className="dshp-button" href={api.fileUrl(project.id, file.path)} download={baseName(file.path)}>{t('files.download')}</a>
              <button
                type="button" className="dshp-button dshp-button-quiet"
                onClick={() => { void run(async () => { await api.fileDelete(project.id, file.path); await reload() }) }}
              >
                {t('files.delete')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function SettingsTab({ project, t, api, run, onDeleted }: { project: ProjectView; t: T; api: Api; run: Run; onDeleted: () => void }) {
  const [name, setName] = useState(project.name)
  const [instructions, setInstructions] = useState(project.instructions)
  const [isolation, setIsolation] = useState(project.isolation)
  const [saved, setSaved] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const dirty = name !== project.name || instructions !== project.instructions || isolation !== project.isolation
  return (
    <div className="dshp-stack">
      <div className="dshp-card dshp-form">
        <Field label={t('form.name')}>
          <input className="dshp-input" value={name} onChange={(event) => { setName(event.target.value); setSaved(false) }} />
        </Field>
        <Field label={t('form.instructions')}>
          <textarea className="dshp-input" rows={10} value={instructions} placeholder={t('form.instructions.placeholder')} onChange={(event) => { setInstructions(event.target.value); setSaved(false) }} />
        </Field>
        <label className="dshp-toggle">
          <input type="checkbox" checked={isolation} disabled={!project.canIsolate} onChange={(event) => { setIsolation(event.target.checked); setSaved(false) }} />
          {t('settings.isolation')}
        </label>
        <p className="dshp-muted">{t(project.canIsolate ? 'settings.isolation.hint' : 'settings.isolation.unavailable')}</p>
        <dl className="dshp-facts">
          <dt>{t('settings.cwd')}</dt><dd className="dshp-mono">{project.cwd}</dd>
          <dt>{t('settings.shared')}</dt><dd className="dshp-mono">{project.sharedDir}</dd>
        </dl>
        <div className="dshp-row dshp-row-end">
          <span className="dshp-grow dshp-muted">{saved ? t('settings.saved') : ''}</span>
          <button
            type="button" className="dshp-button dshp-button-primary" disabled={!dirty || name.trim() === ''}
            onClick={() => { void run(async () => { await api.updateProject(project.id, { name, instructions, isolation }); setSaved(true) }) }}
          >
            {t('settings.save')}
          </button>
        </div>
      </div>
      <div className="dshp-card dshp-row">
        <p className="dshp-muted dshp-grow">{t('settings.delete.hint')}</p>
        {confirming ? (
          <>
            <button type="button" className="dshp-button" onClick={() => { setConfirming(false) }}>{t('form.cancel')}</button>
            <button type="button" className="dshp-button dshp-button-danger" onClick={() => { void run(async () => { await api.deleteProject(project.id); onDeleted() }) }}>{t('settings.delete.confirm')}</button>
          </>
        ) : (
          <button type="button" className="dshp-button dshp-button-danger" onClick={() => { setConfirming(true) }}>{t('settings.delete')}</button>
        )}
      </div>
    </div>
  )
}

function ProjectDetail({ project, t, api, run, stamp, openSession, onDeleted }: {
  project: ProjectView; t: T; api: Api; run: Run; stamp: string; openSession: (id: string) => void; onDeleted: () => void
}) {
  const [tab, setTab] = useState<Tab>('chat')
  const tabs: readonly Tab[] = ['chat', 'threads', 'memory', 'files', 'settings']
  const openChat = (): void => {
    void run(async () => { openSession((await api.coordinator(project.id, chatTitle(project, t))).sessionId) })
  }
  return (
    <section className="dshp-detail">
      <header className="dshp-detail-head">
        <div className="dshp-grow">
          <h2 className="dshp-project-name">{project.name}</h2>
          <p className="dshp-meta dshp-mono">{project.cwd}</p>
        </div>
        <button type="button" className="dshp-button" onClick={openChat}>
          {t('chat.open')}
        </button>
      </header>
      <div className="dshp-tabs" role="tablist">
        {tabs.map(name => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} className={tab === name ? 'dshp-tab dshp-tab-active' : 'dshp-tab'} onClick={() => { setTab(name) }}>
            {t(`tab.${name}`)}
            {name === 'chat' && project.coordinator?.running === true ? <span className="dshp-pulse" aria-hidden="true" /> : null}
            {name === 'threads' ? <span className="dshp-count">{project.threads.filter(thread => !thread.resolved).length}</span> : null}
          </button>
        ))}
      </div>
      <div className="dshp-tabpanel" role="tabpanel">
        {tab === 'chat' ? <ChatTab project={project} t={t} api={api} run={run} openSession={openSession} showThreads={() => { setTab('threads') }} /> : null}
        {tab === 'threads' ? <ThreadsTab project={project} t={t} api={api} run={run} openSession={openSession} /> : null}
        {tab === 'memory' ? <MemoryTab project={project} t={t} api={api} run={run} stamp={stamp} /> : null}
        {tab === 'files' ? <FilesTab project={project} t={t} api={api} run={run} stamp={stamp} /> : null}
        {tab === 'settings' ? <SettingsTab key={project.id} project={project} t={t} api={api} run={run} onDeleted={onDeleted} /> : null}
      </div>
    </section>
  )
}

/**
 * The page behind the sidebar's Projects entry.
 * @param props - the locale function, the API client and the navigation action injected at registration.
 * @returns the panel.
 */
export function ProjectsPage({ t, api, openSession }: ProjectsPageProps) {
  const [error, setError] = useState<string | undefined>(undefined)
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [creating, setCreating] = useState(false)
  const report = useCallback((message: string) => { setError(message) }, [])
  const { projects, refresh, stamp } = useProjects(api, report)
  const run = useCallback<Run>(async (work) => {
    try {
      await work()
      setError(undefined)
      await refresh()
      return true
    } catch (failure: unknown) {
      setError(failure instanceof ApiError || failure instanceof Error ? failure.message : String(failure))
      return false
    }
  }, [refresh])
  const current = projects?.find(project => project.id === selected) ?? projects?.[0]
  return (
    <div className="dshp-root">
      <aside className="dshp-rail">
        <header className="dshp-rail-head">
          <h1 className="dshp-title">{t('title')}</h1>
          <button type="button" className="dshp-button" onClick={() => { setCreating(true) }}>+ {t('new')}</button>
        </header>
        <nav className="dshp-projects">
          {(projects ?? []).map((project) => {
            const open = project.threads.filter(thread => !thread.resolved)
            const attention = open.filter(needsAttention).length
            const running = project.coordinator?.running === true || open.some(thread => thread.running)
            return (
              <button
                key={project.id} type="button"
                className={project.id === current?.id && !creating ? 'dshp-project dshp-project-active' : 'dshp-project'}
                onClick={() => { setSelected(project.id); setCreating(false) }}
              >
                <span className="dshp-project-label">{project.name}</span>
                {running ? <span className="dshp-pulse" aria-label={t('state.running')} /> : null}
                {attention > 0 ? <span className="dshp-count dshp-count-attention">{attention}</span> : null}
              </button>
            )
          })}
        </nav>
      </aside>
      <main className="dshp-main">
        {error === undefined ? null : (
          <div className="dshp-error" role="alert">
            <span className="dshp-grow">{error}</span>
            <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { setError(undefined) }}>{t('error.dismiss')}</button>
          </div>
        )}
        {creating ? (
          <NewProjectForm t={t} api={api} run={run} onDone={(id) => { setCreating(false); if (id !== undefined) setSelected(id) }} />
        ) : projects === undefined ? null : current === undefined ? (
          <div className="dshp-empty">
            <h2>{t('empty.title')}</h2>
            <p>{t('empty.body')}</p>
            <button type="button" className="dshp-button dshp-button-primary" onClick={() => { setCreating(true) }}>{t('new')}</button>
          </div>
        ) : (
          <ProjectDetail key={current.id} project={current} t={t} api={api} run={run} stamp={stamp} openSession={openSession} onDeleted={() => { setSelected(undefined) }} />
        )}
      </main>
    </div>
  )
}
