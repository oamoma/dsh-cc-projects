/** One thread, opened beside the project conversation: its exchange, checklist, outputs and a box to reply in. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError, type Api, type ProjectView, type ThreadView } from './api.ts'
import { asksPerson, clock, Composer, DecisionCard, Icon, Markdown, Outputs, relativeTime, standingOf, StateBadge, StateDot, stateLabel, type Run, type T } from './parts.tsx'

const REMIND_DAYS = [1, 3, 7] as const

export function Checklist({ thread }: { thread: ThreadView }) {
  if (thread.checklist.length === 0) return null
  const completed = thread.checklist.filter(item => item.status === 'completed').length
  return (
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
  )
}

export function ThreadPanel({ project, thread, t, api, run, openSession, onBack, onClose }: {
  project: ProjectView; thread: ThreadView; t: T; api: Api; run: Run
  openSession: (id: string) => void; onBack: () => void; onClose: () => void
}) {
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(thread.title)
  const [snoozing, setSnoozing] = useState(false)
  const [briefOpen, setBriefOpen] = useState(false)
  const lines = useRef<HTMLDivElement>(null)
  const update = (patch: Parameters<Api['updateThread']>[2]): Promise<boolean> =>
    run(() => api.updateThread(project.id, thread.id, patch).then(() => undefined))
  const asking = asksPerson(project, thread.id)
  const standing = standingOf(thread, asking)
  const decisions = project.decisions.filter(decision => decision.threadId === thread.id)

  // Everything said in the thread, in the order it happened: messages in, reports out, questions asked.
  const timeline = useMemo(() => {
    const items: { at: number; key: string; node: ReactNode }[] = []
    for (const [index, note] of (thread.notes ?? []).entries()) {
      items.push({
        at: note.at, key: `n${index}`, node: note.from === 'user' ? (
          <div className="dshp-line dshp-line-user">
            <div className="dshp-bubble">{note.text}</div>
            <span className="dshp-meta">{clock(note.at)}</span>
          </div>
        ) : (
          <div className="dshp-line dshp-line-relay">
            <span className="dshp-meta">{note.from === 'coordinator' ? t('chat.coordinator') : `${t('thread.from')} ${note.fromThread ?? ''}`} · {clock(note.at)}</span>
            <div className="dshp-quote">{note.text}</div>
          </div>
        ),
      })
    }
    // A question shows as its card; the report the Host recorded with it would only repeat the question.
    const asked = new Set(decisions.map(decision => decision.question))
    for (const [index, report] of thread.reports.entries()) {
      if (report.state === 'blocked' && asked.has(report.summary)) continue
      items.push({
        at: report.at, key: `r${index}`, node: (
          <div className="dshp-line dshp-line-report">
            <span className="dshp-meta dshp-row"><StateBadge state={report.state} t={t} />{clock(report.at)}</span>
            <Markdown text={report.summary} />
            <Outputs project={project} files={report.files} api={api} t={t} />
          </div>
        ),
      })
    }
    for (const decision of decisions) {
      items.push({ at: decision.at, key: decision.id, node: <DecisionCard project={project} decision={decision} t={t} api={api} run={run} /> })
    }
    return items.sort((a, b) => a.at - b.at)
  }, [api, decisions, project, run, t, thread.notes, thread.reports])

  useEffect(() => { if (lines.current !== null) lines.current.scrollTop = lines.current.scrollHeight }, [timeline.length, thread.running, thread.id])

  const merge = (): void => {
    void run(async () => {
      if ((await api.updateThread(project.id, thread.id, { merge: true })).conflict !== undefined) throw new ApiError(t('thread.merge.conflict'))
    })
  }
  return (
    <aside className="dshp-side dshp-thread" aria-label={thread.title}>
      <header className="dshp-side-head">
        <button type="button" className="dshp-iconbutton" aria-label={t('side.back')} title={t('side.back')} onClick={onBack}><Icon name="back" /></button>
        {renaming ? (
          <form className="dshp-grow" onSubmit={(event) => { event.preventDefault(); void update({ title }).then((ok) => { if (ok) setRenaming(false) }) }}>
            <input
              className="dshp-input dshp-thread-rename" autoFocus value={title} aria-label={t('thread.title')}
              onChange={(event) => { setTitle(event.target.value) }}
              onKeyDown={(event) => { if (event.key === 'Escape') setRenaming(false) }}
              onBlur={() => { setRenaming(false) }}
            />
          </form>
        ) : (
          <h3 className="dshp-side-title dshp-thread-title" onDoubleClick={() => { setTitle(thread.title); setRenaming(true) }}>{thread.title}</h3>
        )}
        {renaming ? null : (
          <button type="button" className="dshp-iconbutton dshp-thread-rename-open" aria-label={t('thread.rename')} title={t('thread.rename')} onClick={() => { setTitle(thread.title); setRenaming(true) }}><Icon name="edit" /></button>
        )}
        <button type="button" className="dshp-iconbutton dshp-thread-session" aria-label={t('thread.open')} title={t('thread.open.hint')} onClick={() => { openSession(thread.sessionId) }}><Icon name="external" /></button>
        <button type="button" className="dshp-iconbutton" aria-label={t('side.close')} title={t('side.close')} onClick={onClose}><Icon name="close" /></button>
      </header>
      <div className="dshp-thread-status">
        <span className={`dshp-standing dshp-standing-${standing}`}>
          <StateDot standing={standing} running={thread.running} />
          {stateLabel(thread, t, asking)}
        </span>
        {thread.merged ? <span className="dshp-badge dshp-badge-done">{t('thread.merged')}</span> : null}
        {thread.snoozed && thread.remindAt !== undefined ? <span className="dshp-badge dshp-badge-snoozed">{t('thread.snoozed')} · {relativeTime(thread.remindAt, t)}</span> : null}
        {thread.resolved ? <span className="dshp-badge">{t('group.resolved')}</span> : null}
        <span className="dshp-meta dshp-grow">
          {thread.id} · {t(thread.startedBy === 'coordinator' ? 'thread.by.coordinator' : 'thread.by.user')} · {relativeTime(thread.updatedAt, t)}
        </span>
      </div>
      <div className="dshp-thread-actions">
        {thread.running ? <button type="button" className="dshp-button" onClick={() => { void update({ stop: true }) }}>{t('thread.stop')}</button> : null}
        {thread.state === 'stopped' ? (
          <button type="button" className="dshp-button dshp-button-primary" onClick={() => { void update({ message: t('thread.resume.message') }) }}>{t('thread.resume')}</button>
        ) : null}
        {thread.unmerged && !thread.running ? <button type="button" className="dshp-button dshp-button-primary" onClick={merge}>{t('thread.merge')}</button> : null}
        {thread.resolved ? null : thread.snoozed ? (
          <button type="button" className="dshp-button" onClick={() => { void update({ remindDays: 0 }) }}>{t('thread.unsnooze')}</button>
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
          <button type="button" className="dshp-button" onClick={() => { setSnoozing(true) }}>{t('thread.snooze')}</button>
        )}
        {snoozing ? null : (
          <button type="button" className="dshp-button" onClick={() => { void update({ resolved: !thread.resolved }) }}>
            {t(thread.resolved ? 'thread.reopen' : 'thread.resolve')}
          </button>
        )}
      </div>
      <div className="dshp-side-body dshp-thread-lines" ref={lines}>
        <div className="dshp-line dshp-line-brief">
          <span className="dshp-meta">{t('thread.brief')} · {clock(thread.createdAt)}</span>
          <div className={briefOpen ? 'dshp-quote' : 'dshp-quote dshp-clamp'} onClick={() => { setBriefOpen(!briefOpen) }}>{thread.brief}</div>
        </div>
        {thread.branch === undefined ? null : (
          <p className="dshp-meta">
            {t('thread.branch')} <code className="dshp-mono">{thread.branch}</code>
            {thread.unmerged ? ` · ${t('thread.unmerged')}` : ''}
          </p>
        )}
        <Checklist thread={thread} />
        {timeline.map(item => <div key={item.key} className="dshp-line-wrap">{item.node}</div>)}
        {thread.waiting !== null ? (
          <div className="dshp-chat-status dshp-row">
            <span className="dshp-badge dshp-badge-blocked">{t(`waiting.${thread.waiting}`)}</span>
            <span className="dshp-grow">{t('thread.waiting')}</span>
            <button type="button" className="dshp-button" onClick={() => { openSession(thread.sessionId) }}>{t('chat.waiting.open')}</button>
          </div>
        ) : thread.running ? (
          <div className="dshp-chat-status dshp-row dshp-muted"><span className="dshp-pulse" aria-hidden="true" />{t('thread.working')}</div>
        ) : thread.reports.length === 0 && timeline.length === 0 ? <p className="dshp-muted">{t('thread.nosummary')}</p> : null}
      </div>
      <Composer
        key={thread.id} className="dshp-thread-composer" placeholder={t('thread.reply.placeholder')} label={t('thread.reply.send')}
        onSend={text => run(async () => { await api.updateThread(project.id, thread.id, { message: text }) })}
      />
    </aside>
  )
}
