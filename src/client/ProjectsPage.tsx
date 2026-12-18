/** The Projects panel: the list of projects, and for one project its conversation with a panel beside it. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, type Api, type ChatEntry, type ProjectView, type ThreadView } from './api.ts'
import type { LocaleKey } from './locales.ts'
import { LibraryPanel, MemoryPanel, NewProjectForm, OverviewPanel, SettingsPanel, threadLine } from './Panels.tsx'
import { asksPerson, attentionCount, clock, Composer, DecisionCard, Icon, Markdown, Outputs, standingOf, StateDot, stateLabel, type Run, type T } from './parts.tsx'
import { ThreadPanel } from './ThreadPanel.tsx'

export interface ProjectsPageProps {
  readonly t: (key: LocaleKey) => string
  readonly api: Api
  /** Show a dsh Session in the conversation area. */
  readonly openSession: (sessionId: string) => void
}

/** What is open beside the conversation. */
type Side = { readonly kind: 'overview' | 'library' | 'memory' | 'settings' } | { readonly kind: 'thread'; readonly id: string } | null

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

const chatTitle = (project: ProjectView, t: T): string => `${project.name} · ${t('chat.name')}`

/** A thread as the conversation shows it: live state, what it is doing, and a click to open it. */
function ThreadCard({ project, thread, t, api, active, outputs, open }: { project: ProjectView; thread: ThreadView; t: T; api: Api; active: boolean; outputs: boolean; open: () => void }) {
  const asking = asksPerson(project, thread.id)
  const standing = standingOf(thread, asking)
  const completed = thread.checklist.filter(item => item.status === 'completed').length
  return (
    <div className={`dshp-threadcard dshp-threadcard-${standing}${active ? ' dshp-threadcard-active' : ''}`} data-thread={thread.id}>
      <button type="button" className="dshp-threadcard-main" onClick={open}>
        <span className="dshp-threadcard-head">
          <StateDot standing={standing} running={thread.running} />
          <span className="dshp-threadcard-title">{thread.title}</span>
          <span className={`dshp-standing dshp-standing-${standing}`}>{thread.resolved ? t('group.resolved') : stateLabel(thread, t, asking)}</span>
          <Icon name="chevron" size={14} />
        </span>
        <span className="dshp-threadcard-line">{threadLine(thread, t)}</span>
        {thread.checklist.length > 0 && standing === 'working' ? (
          <span className="dshp-threadcard-progress">
            <span className="dshp-progress"><span style={{ width: `${(completed / thread.checklist.length) * 100}%` }} /></span>
            <span className="dshp-meta">{completed}/{thread.checklist.length}</span>
          </span>
        ) : null}
      </button>
      {outputs ? <Outputs project={project} files={thread.files} api={api} t={t} /> : null}
    </div>
  )
}

/**
 * @param first - whether this is the first line of its thread, which is where the thread's card goes.
 * @param delivery - whether this line is the thread's latest delivery of files, the one place they are offered.
 */
function ChatLine({ project, entry, first, delivery, t, api, run, side, openThread }: {
  project: ProjectView; entry: ChatEntry; first: boolean; delivery: boolean; t: T; api: Api; run: Run; side: Side; openThread: (id: string) => void
}) {
  if (entry.role === 'user') {
    return (
      <div className="dshp-line dshp-line-user dshp-chat-user">
        <div className="dshp-bubble">{entry.text}</div>
        <span className="dshp-meta">{clock(entry.at)}</span>
      </div>
    )
  }
  const thread = entry.threadId === undefined ? undefined : project.threads.find(candidate => candidate.id === entry.threadId)
  const title = thread?.title ?? entry.threadTitle ?? entry.threadId ?? ''
  if (entry.kind === 'decision') {
    const decision = project.decisions.find(candidate => candidate.id === entry.decisionId)
    if (decision === undefined) return null
    return (
      <div className="dshp-line dshp-chat-decision">
        <DecisionCard
          project={project} decision={decision} t={t} api={api} run={run}
          from={thread === undefined ? <span className="dshp-meta">{t('chat.coordinator')} · {clock(entry.at)}</span> : (
            <button type="button" className="dshp-linkbutton" onClick={() => { openThread(thread.id) }}>{title}</button>
          )}
        />
      </div>
    )
  }
  // What the coordinator passed on to a thread that is already at work: a line that points at that thread.
  if (entry.kind === 'routed') {
    return (
      <div className="dshp-line dshp-chat-update dshp-chat-routed" data-thread={entry.threadId}>
        <button type="button" className="dshp-update" disabled={thread === undefined} onClick={() => { if (thread !== undefined) openThread(thread.id) }}>
          <span className="dshp-update-mark dshp-badge-working" aria-hidden="true" />
          <span className="dshp-update-title">{title}</span>
          <span className="dshp-meta">{t('chat.thread.routed')} · {clock(entry.at)}</span>
        </button>
        <p className="dshp-update-text dshp-clamp">{entry.text}</p>
      </div>
    )
  }
  if (entry.role === 'coordinator') {
    return (
      <div className="dshp-line dshp-chat-coordinator">
        <Markdown text={entry.text} />
        <span className="dshp-meta">{t('chat.coordinator')} · {clock(entry.at)}</span>
      </div>
    )
  }
  // A thread shows as one live card where it first appears; what it says later is a line that points back to it.
  if (thread !== undefined && (entry.kind === 'started' || first)) {
    return (
      <div className="dshp-line dshp-chat-thread">
        <ThreadCard project={project} thread={thread} t={t} api={api} active={side?.kind === 'thread' && side.id === thread.id} outputs={delivery} open={() => { openThread(thread.id) }} />
      </div>
    )
  }
  // The card is live and the coordinator tells the person what a report said, so a later report only gets
  // a line of its own when it delivers files. What a thread asks the coordinator always shows.
  if (entry.kind === 'started' || (entry.state !== undefined && !delivery)) return null
  return (
    <div className="dshp-line dshp-chat-update">
      <button type="button" className="dshp-update" disabled={thread === undefined} onClick={() => { if (thread !== undefined) openThread(thread.id) }}>
        <span className={`dshp-update-mark dshp-badge-${entry.state ?? 'working'}`} aria-hidden="true" />
        <span className="dshp-update-title">{title}</span>
        <span className="dshp-meta">{entry.state === undefined ? t('chat.thread.said') : t('chat.thread.delivered')} · {clock(entry.at)}</span>
      </button>
      {entry.state === undefined ? <p className="dshp-update-text dshp-clamp">{entry.text}</p> : null}
      <Outputs project={project} files={entry.files} api={api} t={t} />
    </div>
  )
}

/** The project conversation: the person and the coordinator, with each thread shown where it started. */
function Chat({ project, t, api, run, side, openSession, openThread }: {
  project: ProjectView; t: T; api: Api; run: Run; side: Side; openSession: (id: string) => void; openThread: (id: string) => void
}) {
  const [entries, setEntries] = useState<readonly ChatEntry[]>([])
  // Messages on their way to the Host: shown the moment they are sent, until the Host shows them itself.
  const [outbox, setOutbox] = useState<readonly { key: number; text: string; at: number }[]>([])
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
  const arrived = (sent: { text: string; at: number }): boolean => entries.some(entry => entry.role === 'user' && entry.text === sent.text && entry.at > sent.at - 60_000)
  const sending = outbox.filter(sent => !arrived(sent))
  const pending = sending.map(sent => sent.text)
  useEffect(() => { if (lines.current !== null) lines.current.scrollTop = lines.current.scrollHeight }, [entries.length, pending.length, coordinator?.running, coordinator?.waiting])
  const send = async (text: string): Promise<boolean> => {
    const sent = { key: Date.now() + Math.random(), text: text.trim(), at: Date.now() }
    setOutbox(known => [...known.filter(entry => Date.now() - entry.at < 60_000), sent])
    const ok = await run(async () => { await api.coordinator(project.id, chatTitle(project, t), text) })
    if (!ok) setOutbox(known => known.filter(entry => entry.key !== sent.key))
    return ok
  }
  const seen = new Set<string>()
  // Per thread, the line that offers its files: the latest report that delivered any, else its card.
  const deliveries = new Map<string, number>()
  for (const entry of entries) {
    if (entry.threadId === undefined) continue
    if ((entry.files?.length ?? 0) > 0 || !deliveries.has(entry.threadId)) deliveries.set(entry.threadId, entry.seq)
  }
  return (
    <section className="dshp-chat" aria-label={t('tab.chat')}>
      <div className="dshp-chat-scroll" ref={lines}>
        <div className="dshp-chat-lines">
          {entries.length === 0 && pending.length === 0 && coordinator?.running !== true ? (
            <div className="dshp-welcome">
              <h3>{project.name}</h3>
              <p>{t('chat.empty')}</p>
            </div>
          ) : null}
          {entries.map((entry) => {
            const first = entry.threadId !== undefined && !seen.has(entry.threadId)
            if (entry.threadId !== undefined) seen.add(entry.threadId)
            return <ChatLine key={entry.seq} project={project} entry={entry} first={first} delivery={entry.threadId !== undefined && deliveries.get(entry.threadId) === entry.seq} t={t} api={api} run={run} side={side} openThread={openThread} />
          })}
          {pending.map((text, index) => (
            <div key={`pending-${index}`} className="dshp-line dshp-line-user dshp-chat-sending">
              <div className="dshp-bubble">{text}</div>
              <span className="dshp-meta">{t('chat.sending')}</span>
            </div>
          ))}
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
      </div>
      <div className="dshp-chat-foot">
        <Composer
          className="dshp-chat-composer" placeholder={t('chat.placeholder')} label={t('chat.send')}
          onSend={send}
        />
      </div>
    </section>
  )
}

function ProjectView_({ project, t, api, run, stamp, openSession, onDeleted }: {
  project: ProjectView; t: T; api: Api; run: Run; stamp: string; openSession: (id: string) => void; onDeleted: () => void
}) {
  // With room for two columns the overview starts open; in a narrow window the conversation comes first.
  const [side, setSide] = useState<Side>(() => window.matchMedia('(max-width: 980px)').matches ? null : { kind: 'overview' })
  const toggle = (kind: 'overview' | 'library' | 'memory' | 'settings'): void => { setSide(side?.kind === kind ? null : { kind }) }
  const openThread = useCallback((id: string) => { setSide({ kind: 'thread', id }) }, [])
  const thread = side?.kind === 'thread' ? project.threads.find(candidate => candidate.id === side.id) : undefined
  const openChat = (): void => {
    void run(async () => { openSession((await api.coordinator(project.id, chatTitle(project, t))).sessionId) })
  }
  const open = project.threads.filter(candidate => !candidate.resolved).length
  const waiting = attentionCount(project)
  const views = [['overview', 'overview'], ['library', 'library'], ['memory', 'memory'], ['settings', 'settings']] as const
  return (
    <section className={side === null ? 'dshp-detail' : 'dshp-detail dshp-detail-split'}>
      <div className="dshp-center">
        <header className="dshp-detail-head">
          <h2 className="dshp-project-name dshp-grow" title={project.cwd}>{project.name}</h2>
          <nav className="dshp-views" aria-label={project.name}>
            {views.map(([kind, icon]) => (
              <button
                key={kind} type="button" aria-pressed={side?.kind === kind || (kind === 'overview' && side?.kind === 'thread')}
                className={side?.kind === kind || (kind === 'overview' && side?.kind === 'thread') ? 'dshp-view dshp-view-active' : 'dshp-view'}
                data-view={kind} onClick={() => { toggle(kind) }}
              >
                <Icon name={icon} />
                <span className="dshp-view-label">{t(`side.${kind}`)}</span>
                {kind === 'overview' && waiting > 0 ? <span className="dshp-count dshp-count-attention">{waiting}</span>
                  : kind === 'overview' && open > 0 ? <span className="dshp-count">{open}</span> : null}
              </button>
            ))}
            <button type="button" className="dshp-view dshp-view-session" title={t('chat.open')} aria-label={t('chat.open')} onClick={openChat}><Icon name="external" /></button>
          </nav>
        </header>
        <Chat project={project} t={t} api={api} run={run} side={side} openSession={openSession} openThread={openThread} />
      </div>
      {side === null ? null
        : side.kind === 'thread' ? (thread === undefined ? null : (
          <ThreadPanel
            key={thread.id} project={project} thread={thread} t={t} api={api} run={run} openSession={openSession}
            onBack={() => { setSide({ kind: 'overview' }) }} onClose={() => { setSide(null) }}
          />
        ))
        : side.kind === 'overview' ? <OverviewPanel project={project} t={t} api={api} run={run} onClose={() => { setSide(null) }} openThread={openThread} />
        : side.kind === 'library' ? <LibraryPanel project={project} t={t} api={api} run={run} stamp={stamp} onClose={() => { setSide(null) }} />
        : side.kind === 'memory' ? <MemoryPanel project={project} t={t} api={api} run={run} stamp={stamp} onClose={() => { setSide(null) }} />
        : <SettingsPanel key={project.id} project={project} t={t} api={api} run={run} onClose={() => { setSide(null) }} onDeleted={onDeleted} />}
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
          <button type="button" className="dshp-iconbutton dshp-new" aria-label={t('new')} title={t('new')} onClick={() => { setCreating(true) }}><Icon name="plus" /></button>
        </header>
        <nav className="dshp-projects">
          {(projects ?? []).map((project) => {
            const attention = attentionCount(project)
            const running = project.coordinator?.running === true || project.threads.some(thread => !thread.resolved && thread.running)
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
          <ProjectView_ key={current.id} project={current} t={t} api={api} run={run} stamp={stamp} openSession={openSession} onDeleted={() => { setSelected(undefined) }} />
        )}
      </main>
    </div>
  )
}
