/** Client half: the Projects entry in the sidebar's panel list and the page it opens. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { api } from './api.ts'
import { en, NS, zh, type LocaleKey } from './locales.ts'
import { ProjectsIcon } from './ProjectsIcon.tsx'
import { ProjectsPage, type ProjectsPageProps } from './ProjectsPage.tsx'

const PANEL_ID = 'dsh-projects' as MainPanelId

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'dsh.projects': LocaleKey
  }
}

export const name = 'dsh-projects-client'
export const inject = ['slots', 'locale', 'uiWorkspace']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-projects: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: (): Omit<ProjectsPageProps, 't'> => ({
      api,
      openSession: (sessionId) => { ctx.uiWorkspace.openSession(sessionId as SessionId) },
    }),
  }, ProjectsPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 5,
    locale: NS,
    label: () => t('panel'),
  }, ProjectsIcon))
}
