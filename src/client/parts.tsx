/** Small pieces every view of the Projects panel shares: text rendering, state marks, cards and the composer. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Api, Decision, ProjectView, ThreadState, ThreadView } from './api.ts'
import type { LocaleKey } from './locales.ts'

export type T = (key: LocaleKey) => string
export type Run = (work: () => Promise<void>) => Promise<boolean>

export function relativeTime(at: number, t: T): string {
  const seconds = Math.round((at - Date.now()) / 1000)
  if (Math.abs(seconds) < 45) return t('time.now')
  const format = new Intl.RelativeTimeFormat(document.documentElement.lang || navigator.language, { numeric: 'auto' })
  const minutes = Math.round(seconds / 60)
  if (Math.abs(minutes) < 60) return format.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (Math.abs(hours) < 24) return format.format(hours, 'hour')
  return format.format(Math.round(hours / 24), 'day')
}

export function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export const baseName = (path: string): string => path.split('/').at(-1) ?? path

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

/** Where a thread stands for the person. One thread is in exactly one of these. */
export type Standing = 'attention' | 'working' | 'review' | 'done' | 'snoozed' | 'resolved'

/**
 * @param thread - the thread as the Host reports it.
 * @param asking - whether a decision card of this thread still waits for an answer.
 */
export function standingOf(thread: ThreadView, asking = false): Standing {
  if (thread.resolved) return 'resolved'
  if (thread.snoozed) return 'snoozed'
  // A session that waits on an approval or an answer needs the person whatever the thread last reported.
  if (asking || thread.waiting !== null || thread.state === 'blocked' || thread.state === 'failed' || thread.state === 'stopped') return 'attention'
  if (thread.state === 'review_ready') return 'review'
  if (thread.state === 'done') return 'done'
  return 'working'
}

export const openDecision = (decision: Decision): boolean => decision.answer === undefined && decision.closed !== true

export const asksPerson = (project: ProjectView, threadId: string): boolean =>
  project.decisions.some(decision => decision.threadId === threadId && openDecision(decision))

/** How many things in a project wait for the person: threads that need them or are ready for review, and open questions. */
export function attentionCount(project: ProjectView): number {
  const threads = project.threads.filter((thread) => {
    const standing = standingOf(thread, asksPerson(project, thread.id))
    return standing === 'attention' || standing === 'review'
  }).length
  return threads + project.decisions.filter(decision => decision.threadId === undefined && openDecision(decision)).length
}

const PATHS = {
  overview: 'M4 5.5h12M4 10h12M4 14.5h8',
  library: 'M3.5 6.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 1.8H15a1.5 1.5 0 0 1 1.5 1.5v5.2A1.5 1.5 0 0 1 15 15H5a1.5 1.5 0 0 1-1.5-1.5z',
  memory: 'M6 3.5h8a1 1 0 0 1 1 1v12l-5-3-5 3v-12a1 1 0 0 1 1-1z',
  settings: 'M4 6h5m4 0h3M4 14h3m4 0h5M11 4v4M9 12v4',
  close: 'M5.5 5.5l9 9m0-9l-9 9',
  back: 'M11.5 5l-5 5 5 5',
  send: 'M10 15.5v-11m0 0L5.5 9M10 4.5 14.5 9',
  plus: 'M10 4.5v11M4.5 10h11',
  chevron: 'M8 5l5 5-5 5',
  external: 'M8 5H5.5A1.5 1.5 0 0 0 4 6.5v8A1.5 1.5 0 0 0 5.5 16h8a1.5 1.5 0 0 0 1.5-1.5V12m-4-8h5v5m0-5-7 7',
  download: 'M10 4v9m0 0-3.5-3.5M10 13l3.5-3.5M4.5 16h11',
  check: 'M5 10.5l3.2 3.2L15 7',
  edit: 'M4.5 15.5l.6-3L13 4.6a1.2 1.2 0 0 1 1.7 0l.7.7a1.2 1.2 0 0 1 0 1.7L7.5 14.9z',
} as const

export function Icon({ name, size = 16 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg className="dshp-icon" width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  )
}

/** The mark in front of a thread wherever it is listed: a colored dot that moves while the thread runs. */
export function StateDot({ standing, running }: { standing: Standing; running: boolean }) {
  return <span className={`dshp-dot dshp-dot-${standing}${running ? ' dshp-dot-live' : ''}`} aria-hidden="true" />
}

export function stateLabel(thread: ThreadView, t: T, asking = false): string {
  if (thread.waiting !== null) return t(`waiting.${thread.waiting}`)
  if (asking) return t('waiting.decision')
  return t(`state.${thread.state}`)
}

export function StateBadge({ state, t }: { state: ThreadState; t: T }) {
  return <span className={`dshp-badge dshp-badge-${state}`}>{t(`state.${state}`)}</span>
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
export function Markdown({ text }: { text: string }) {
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

/** A delivered file: what it is called, where it sits in the shared folder, and a click to download it. */
export function OutputCard({ project, path, api, detail, t }: { project: ProjectView; path: string; api: Api; detail?: string; t: T }) {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  const kind = dot > 0 && name.length - dot <= 6 ? name.slice(dot + 1).toUpperCase() : 'FILE'
  const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  return (
    <a className="dshp-output" href={api.fileUrl(project.id, path)} download={name} title={path}>
      <span className="dshp-output-kind" aria-hidden="true">{kind.slice(0, 4)}</span>
      <span className="dshp-output-text">
        <span className="dshp-output-name">{name}</span>
        <span className="dshp-meta">{[folder, detail].filter(part => part !== undefined && part !== '').join(' · ') || t('files.download')}</span>
      </span>
      <Icon name="download" />
    </a>
  )
}

export function Outputs({ project, files, api, t }: { project: ProjectView; files: readonly string[] | undefined; api: Api; t: T }) {
  if (files === undefined || files.length === 0) return null
  return (
    <ul className="dshp-outputs" aria-label={t('thread.files')}>
      {files.map(path => <li key={path}><OutputCard project={project} path={path} api={api} t={t} /></li>)}
    </ul>
  )
}

/** One question, a few options, one recommended. Answered cards keep showing what was picked. */
export function DecisionCard({ project, decision, t, api, run, from }: {
  project: ProjectView; decision: Decision; t: T; api: Api; run: Run; from?: ReactNode
}) {
  const [sending, setSending] = useState<number | undefined>(undefined)
  const open = openDecision(decision)
  const pick = (index: number): void => {
    if (!open || sending !== undefined) return
    setSending(index)
    void run(async () => { await api.decide(project.id, decision.id, index) }).finally(() => { setSending(undefined) })
  }
  return (
    <section className={open ? 'dshp-decision dshp-decision-open' : 'dshp-decision'} aria-label={t('decision.label')}>
      <header className="dshp-decision-head">
        <span className="dshp-decision-tag">{t(open ? 'decision.label' : decision.answer === undefined ? 'decision.closed' : 'decision.answered')}</span>
        {from}
      </header>
      <p className="dshp-decision-question">{decision.question}</p>
      <ul className="dshp-decision-options">
        {decision.options.map((option, index) => {
          const picked = decision.answer === index
          return (
            <li key={index}>
              <button
                type="button" disabled={!open || sending !== undefined} aria-pressed={picked}
                className={`dshp-option${picked ? ' dshp-option-picked' : ''}${open && index === decision.recommended ? ' dshp-option-recommended' : ''}`}
                onClick={() => { pick(index) }}
              >
                <span className="dshp-option-mark" aria-hidden="true">{picked ? <Icon name="check" size={14} /> : index + 1}</span>
                <span className="dshp-option-text">
                  <span className="dshp-option-label">
                    {option.label}
                    {index === decision.recommended ? <span className="dshp-option-tag">{t('decision.recommended')}</span> : null}
                  </span>
                  {option.consequence === '' ? null : <span className="dshp-option-note">{option.consequence}</span>}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {decision.reason === undefined || !open ? null : <p className="dshp-meta">{t('decision.reason')}{decision.reason}</p>}
    </section>
  )
}

/** The box to write in: grows with its text, Enter sends, Shift+Enter breaks the line. */
export function Composer({ placeholder, label, onSend, className, autoFocus }: {
  placeholder: string; label: string; onSend: (text: string) => Promise<boolean>; className?: string; autoFocus?: boolean
}) {
  const [text, setText] = useState('')
  // Sends go out one after another in the order they were written, without holding the box.
  const line = useRef<Promise<unknown>>(Promise.resolve())
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const element = box.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`
  }, [text])
  const send = (): void => {
    const sent = text
    if (sent.trim() === '') return
    // The box empties at once, so the next message can be written while this one is on its way.
    setText('')
    line.current = line.current.then(() => onSend(sent)).then((ok) => {
      // A message that could not be sent comes back into the box, unless something new was written meanwhile.
      if (!ok) setText(now => now === '' ? sent : now)
    })
  }
  return (
    <div className={`dshp-composer${className === undefined ? '' : ` ${className}`}`}>
      <textarea
        ref={box} rows={1} value={text} placeholder={placeholder} aria-label={placeholder} autoFocus={autoFocus}
        onChange={(event) => { setText(event.target.value) }}
        onKeyDown={(event) => {
          // Enter while an input method is composing picks a candidate; it must not send.
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
          event.preventDefault()
          send()
        }}
      />
      <button type="button" className="dshp-send" aria-label={label} title={label} disabled={text.trim() === ''} onClick={send}>
        <Icon name="send" />
      </button>
    </div>
  )
}
