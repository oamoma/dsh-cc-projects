/** The panels that open beside the conversation: overview of threads, library, memory and settings. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Api, FileEntry, ProjectView, ThreadView } from './api.ts'
import { asksPerson, formatBytes, Icon, OutputCard, relativeTime, standingOf, StateDot, stateLabel, type Run, type Standing, type T } from './parts.tsx'

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="dshp-field">
      <span className="dshp-field-label">{label}</span>
      {children}
    </label>
  )
}

export function SidePanel({ title, t, onClose, actions, children, className }: {
  title: string; t: T; onClose: () => void; actions?: ReactNode; children: ReactNode; className?: string
}) {
  return (
    <aside className={`dshp-side${className === undefined ? '' : ` ${className}`}`} aria-label={title}>
      <header className="dshp-side-head">
        <h3 className="dshp-side-title">{title}</h3>
        {actions}
        <button type="button" className="dshp-iconbutton" aria-label={t('side.close')} title={t('side.close')} onClick={onClose}><Icon name="close" /></button>
      </header>
      <div className="dshp-side-body">{children}</div>
    </aside>
  )
}

export function NewProjectForm({ t, api, run, onDone }: { t: T; api: Api; run: Run; onDone: (id?: string) => void }) {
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
    <div className="dshp-page">
      <form className="dshp-card dshp-form dshp-newproject" onSubmit={(event) => { event.preventDefault(); submit() }}>
        <h2 className="dshp-page-title">{t('new')}</h2>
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
    </div>
  )
}

const GROUPS: readonly Standing[] = ['attention', 'working', 'review', 'done', 'snoozed', 'resolved']

/** What a thread is doing right now, in one line: its step in progress, else what it last reported. */
export function threadLine(thread: ThreadView, t: T): string {
  const step = thread.checklist.find(item => item.status === 'in_progress')
  if (thread.state === 'working' && step !== undefined) return step.content
  return thread.summary === '' ? t('thread.nosummary') : thread.summary.replace(/\s+/g, ' ')
}

/** Every thread of the project in a compact list, grouped by where it stands for the person. */
export function OverviewPanel({ project, t, api, run, onClose, openThread }: {
  project: ProjectView; t: T; api: Api; run: Run; onClose: () => void; openThread: (id: string) => void
}) {
  const [creating, setCreating] = useState(false)
  const [brief, setBrief] = useState('')
  const [title, setTitle] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const groups = useMemo(() => {
    const newest = (a: ThreadView, b: ThreadView): number => b.updatedAt - a.updatedAt
    return GROUPS.map(standing => ({
      standing,
      threads: project.threads.filter(thread => standingOf(thread, asksPerson(project, thread.id)) === standing).sort(newest),
    })).filter(group => group.threads.length > 0)
  }, [project])
  const start = (): void => {
    void run(async () => {
      const started = await api.startThread(project.id, { title, brief })
      setBrief('')
      setTitle('')
      setCreating(false)
      openThread(started.thread.id)
    })
  }
  return (
    <SidePanel
      title={t('side.overview')} t={t} onClose={onClose} className="dshp-overview"
      actions={<button type="button" className="dshp-button dshp-button-quiet dshp-newthread-open" onClick={() => { setCreating(true) }}><Icon name="plus" size={14} />{t('thread.create')}</button>}
    >
      {creating ? (
        <div className="dshp-card dshp-form dshp-newthread">
          <input className="dshp-input" value={title} autoFocus placeholder={t('thread.title.placeholder')} aria-label={t('thread.title')} onChange={(event) => { setTitle(event.target.value) }} />
          <textarea className="dshp-input" rows={4} value={brief} placeholder={t('thread.brief.placeholder')} aria-label={t('thread.brief')} onChange={(event) => { setBrief(event.target.value) }} />
          <div className="dshp-row dshp-row-end">
            <button type="button" className="dshp-button dshp-button-quiet" onClick={() => { setCreating(false) }}>{t('thread.cancel')}</button>
            <button type="button" className="dshp-button dshp-button-primary" disabled={brief.trim() === '' || title.trim() === ''} onClick={start}>{t('thread.start')}</button>
          </div>
        </div>
      ) : null}
      {groups.length === 0 && !creating ? <p className="dshp-muted dshp-empty-line">{t('threads.empty')}</p> : null}
      {groups.map((group) => {
        const folded = group.standing === 'resolved' && !showResolved
        return (
          <section key={group.standing} className="dshp-group" data-group={group.standing}>
            <h4 className="dshp-group-head">
              {group.standing === 'resolved' ? (
                <button type="button" className="dshp-group-fold" aria-expanded={!folded} onClick={() => { setShowResolved(!showResolved) }}>
                  {t('group.resolved')} <span className="dshp-count">{group.threads.length}</span>
                  <span className={folded ? 'dshp-turn' : 'dshp-turn dshp-turn-open'}><Icon name="chevron" size={12} /></span>
                </button>
              ) : (<>{t(`group.${group.standing}`)} <span className={group.standing === 'attention' ? 'dshp-count dshp-count-attention' : 'dshp-count'}>{group.threads.length}</span></>)}
            </h4>
            {folded ? null : (
              <ul className="dshp-rows">
                {group.threads.map((thread) => {
                  const asking = asksPerson(project, thread.id)
                  const completed = thread.checklist.filter(item => item.status === 'completed').length
                  return (
                    <li key={thread.id}>
                      <button type="button" className="dshp-threadrow" onClick={() => { openThread(thread.id) }}>
                        <StateDot standing={group.standing} running={thread.running} />
                        <span className="dshp-threadrow-text">
                          <span className="dshp-threadrow-title">{thread.title}</span>
                          <span className="dshp-threadrow-line">{threadLine(thread, t)}</span>
                        </span>
                        <span className="dshp-threadrow-meta">
                          <span>{group.standing === 'attention' || group.standing === 'snoozed' ? (thread.snoozed && thread.remindAt !== undefined ? relativeTime(thread.remindAt, t) : stateLabel(thread, t, asking)) : relativeTime(thread.updatedAt, t)}</span>
                          {thread.checklist.length > 0 && group.standing === 'working' ? <span>{completed}/{thread.checklist.length}</span> : null}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )
      })}
    </SidePanel>
  )
}

/** The project's shared folder: files the person added and everything threads delivered. */
export function LibraryPanel({ project, t, api, run, stamp, onClose }: { project: ProjectView; t: T; api: Api; run: Run; stamp: string; onClose: () => void }) {
  const [files, setFiles] = useState<readonly FileEntry[]>([])
  const picker = useRef<HTMLInputElement>(null)
  const reload = useCallback(() => run(async () => { setFiles((await api.filesList(project.id)).files) }), [api, project.id, run])
  useEffect(() => { void reload() }, [reload, stamp])
  // Which thread delivered a file, so the library says where each one came from.
  const origin = useMemo(() => {
    const map = new Map<string, string>()
    for (const thread of project.threads) {
      for (const report of thread.reports) for (const path of report.files ?? []) map.set(path, thread.title)
    }
    return map
  }, [project.threads])
  const upload = (list: FileList | null): void => {
    if (list === null || list.length === 0) return
    void run(async () => {
      for (const file of Array.from(list)) await api.fileUpload(project.id, file.name, file)
      if (picker.current !== null) picker.current.value = ''
      await reload()
    })
  }
  return (
    <SidePanel
      title={t('side.library')} t={t} onClose={onClose} className="dshp-library"
      actions={<button type="button" className="dshp-button dshp-button-quiet dshp-upload" onClick={() => { picker.current?.click() }}><Icon name="plus" size={14} />{t('files.upload')}</button>}
    >
      <input ref={picker} type="file" multiple hidden onChange={(event) => { upload(event.target.files) }} />
      <p className="dshp-meta">{t('files.hint')} <code className="dshp-mono">{project.sharedDir}</code></p>
      {files.length === 0 ? <p className="dshp-muted dshp-empty-line">{t('files.empty')}</p> : (
        <ul className="dshp-files">
          {files.map(file => (
            <li key={file.path} className="dshp-file">
              <OutputCard project={project} path={file.path} api={api} t={t} detail={[formatBytes(file.size), relativeTime(file.updatedAt, t), origin.get(file.path)].filter(part => part !== undefined).join(' · ')} />
              <button
                type="button" className="dshp-iconbutton dshp-file-delete" aria-label={t('files.delete')} title={t('files.delete')}
                onClick={() => { void run(async () => { await api.fileDelete(project.id, file.path); await reload() }) }}
              >
                <Icon name="close" size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </SidePanel>
  )
}

export function MemoryPanel({ project, t, api, run, stamp, onClose }: { project: ProjectView; t: T; api: Api; run: Run; stamp: string; onClose: () => void }) {
  const [documents, setDocuments] = useState<readonly FileEntry[]>([])
  const [selected, setSelected] = useState<string>('MEMORY.md')
  const [content, setContent] = useState('')
  const [loaded, setLoaded] = useState('')
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [saved, setSaved] = useState(false)
  const reload = useCallback(() => run(async () => { setDocuments((await api.memoryList(project.id)).documents) }), [api, project.id, run])
  // Threads write memory while this panel is open, so the list follows the Host's change counter.
  useEffect(() => { void reload() }, [reload, stamp])
  useEffect(() => {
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
    <SidePanel
      title={t('side.memory')} t={t} onClose={onClose} className="dshp-memory"
      actions={<button type="button" className="dshp-button dshp-button-quiet dshp-newdoc" onClick={() => { setAdding(true) }}><Icon name="plus" size={14} />{t('memory.new')}</button>}
    >
      <p className="dshp-meta">{t('memory.hint')}</p>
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
          <form onSubmit={(event) => { event.preventDefault(); add() }}>
            <input
              className="dshp-input dshp-mono" autoFocus value={newName} placeholder={t('memory.new.placeholder')}
              onChange={(event) => { setNewName(event.target.value) }} onKeyDown={(event) => { if (event.key === 'Escape') setAdding(false) }}
            />
          </form>
        ) : null}
      </nav>
      <div className="dshp-editor">
        <textarea className="dshp-input dshp-mono dshp-editor-text" value={content} spellCheck={false} aria-label={selected} onChange={(event) => { setContent(event.target.value); setSaved(false) }} />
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
    </SidePanel>
  )
}

export function SettingsPanel({ project, t, api, run, onClose, onDeleted }: { project: ProjectView; t: T; api: Api; run: Run; onClose: () => void; onDeleted: () => void }) {
  const [name, setName] = useState(project.name)
  const [instructions, setInstructions] = useState(project.instructions)
  const [isolation, setIsolation] = useState(project.isolation)
  const [saved, setSaved] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const dirty = name !== project.name || instructions !== project.instructions || isolation !== project.isolation
  return (
    <SidePanel title={t('side.settings')} t={t} onClose={onClose} className="dshp-settings">
      <div className="dshp-form">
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
        <p className="dshp-meta">{t(project.canIsolate ? 'settings.isolation.hint' : 'settings.isolation.unavailable')}</p>
        <dl className="dshp-facts">
          <dt>{t('settings.cwd')}</dt><dd className="dshp-mono">{project.cwd}</dd>
          <dt>{t('settings.shared')}</dt><dd className="dshp-mono">{project.sharedDir}</dd>
        </dl>
        <div className="dshp-row dshp-row-end">
          <span className="dshp-grow dshp-muted">{saved ? t('settings.saved') : ''}</span>
          <button
            type="button" className="dshp-button dshp-button-primary dshp-settings-save" disabled={!dirty || name.trim() === ''}
            onClick={() => { void run(async () => { await api.updateProject(project.id, { name, instructions, isolation }); setSaved(true) }) }}
          >
            {t('settings.save')}
          </button>
        </div>
      </div>
      <div className="dshp-danger">
        <p className="dshp-meta">{t('settings.delete.hint')}</p>
        <div className="dshp-row dshp-row-end">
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
    </SidePanel>
  )
}
