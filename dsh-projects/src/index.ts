/**
 * dsh-projects: Claude Code style projects for DeepSeek Harness.
 *
 * A project has a name, standing instructions and a working directory. Its coordinator is a dsh Session the person
 * talks to; each piece of work runs in a thread, another dsh Session, that reports its state back. Every session of
 * a project shares one memory folder and one files folder. This Host half owns the state, the model-facing tools,
 * the prompt contributions and the HTTP API; the Client half (src/client) is the Projects panel of the Web UI.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import type { IncomingMessage } from 'node:http'
import { API_PREFIX, handle, MAX_UPLOAD_BYTES } from './http.ts'
import { policySection, runtimeContext } from './prompts.ts'
import { ProjectRuntime } from './runtime.ts'
import { ProjectStore } from './store.ts'
import { registerTools } from './tools.ts'

export const name = 'dsh-projects'
export const inject = ['tools', 'agents', 'systemPrompt', 'sessions', 'sessionController', 'workspaceRegistry', 'webServer']

export interface Config {
  /** Folder that holds one directory per project. Defaults to `$DSH_HOME/projects`. */
  root?: string
}

export const Config: z<Config> = z.object({
  root: z.string(),
})

/** After the Team policy (600) and before the tool sections (800 and up). */
const SECTION_ORDER = 650
/** After the built-in runtime facts such as the working directory (100 to 220). */
const CONTEXT_ORDER = 300

/** Read a Node request into a Fetch request, refusing bodies beyond the upload limit while they arrive. */
async function toRequest(req: IncomingMessage): Promise<Request> {
  const method = (req.method ?? 'GET').toUpperCase()
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(key, value)
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers })
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.byteLength
    // The API answers 413 from the declared or actual length; stop buffering just past the limit.
    if (size <= MAX_UPLOAD_BYTES + 1) chunks.push(buffer)
  }
  return new Request(url, { method, headers, body: Buffer.concat(chunks) })
}

export function apply(ctx: Context, config: Config = {}): void {
  const store = new ProjectStore(config.root === undefined || config.root === '' ? dshHomePath('projects') : config.root)
  const runtime = new ProjectRuntime(ctx, store)
  runtime.observe()
  registerTools(ctx, store, runtime)
  // A deleted project takes its roles with it, whichever path deleted it.
  ctx.effect(() => store.onChange(() => { ctx.emit('dsh-projects/roles-changed') }), 'dsh-projects: role sync')

  ctx.systemPrompt.section({
    name: 'dsh-projects:policy',
    order: SECTION_ORDER,
    interpolate: false,
    retirement: 'This session no longer belongs to a project. The project instructions no longer apply.',
    text: ({ agent }) => {
      const role = agent === undefined ? undefined : store.roleOf(agent.id)
      return role === undefined ? '' : policySection(role, store.filesDir(role.project.id))
    },
  })
  ctx.systemPrompt.context({
    name: 'dsh-projects:state',
    order: CONTEXT_ORDER,
    interpolate: false,
    text: ({ agent }) => {
      const role = agent === undefined ? undefined : store.roleOf(agent.id)
      return role === undefined ? '' : runtimeContext(role, store.memoryIndex(role.project.id))
    },
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    auth: 'required',
    path: API_PREFIX,
    handler: async (req, res, peer) => {
      let response: Response
      if (peer?.principal.kind !== 'owner') {
        // Projects start sessions that run tools on this machine, so only the owner may drive them.
        response = new Response(JSON.stringify({ error: { code: 'forbidden', message: 'owner access required' } }), {
          status: 403, headers: { 'content-type': 'application/json; charset=utf-8' },
        })
      } else {
        response = await handle(await toRequest(req), store, runtime)
      }
      res.statusCode = response.status
      response.headers.forEach((value, key) => { res.setHeader(key, value) })
      res.end(Buffer.from(await response.arrayBuffer()))
    },
  }), `dsh-projects: ${API_PREFIX}`)

  ctx.logger.info(`dsh-projects: ${store.list().length} project(s) under ${store.root}`)
}
