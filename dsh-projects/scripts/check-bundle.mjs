// Offline checks of the built package against the contract the dsh Web UI loads client plugins by.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLATFORM_MODULES } from './platform.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const problems = []
const expect = (ok, message) => { if (!ok) problems.push(message) }

expect(manifest.dsh?.client?.platform === 'web', 'dsh.client.platform must be "web"')
expect(manifest.exports?.['./client'] === './lib/client.js', 'exports["./client"] must point at ./lib/client.js')
expect(existsSync(resolve(root, 'lib/index.js')), 'lib/index.js is missing; run npm run build')
expect(existsSync(resolve(root, 'lib/client.js')), 'lib/client.js is missing; run npm run build')
if (problems.length === 0) {
  const client = readFileSync(resolve(root, 'lib/client.js'), 'utf8')
  expect(client.startsWith(`window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:`), 'client bundle must start by registering its factory under the package name')
  expect(/return module\.exports\},meta:\(\)=>/.test(client), 'client bundle must return module.exports and carry its stylesheet metadata')
  const allowed = new Set(PLATFORM_MODULES.flatMap(name => [name, `${name}/client`]))
  for (const [, specifier] of client.matchAll(/require\("([^"]+)"\)/g)) {
    expect(allowed.has(specifier), `client bundle requires "${specifier}", which the Web UI shell does not provide`)
  }
  const host = await import(resolve(root, 'lib/index.js')).catch(error => ({ error }))
  if ('error' in host) {
    // Outside a dsh install the Host half's peers may be absent; its shape is still checked from the text.
    const text = readFileSync(resolve(root, 'lib/index.js'), 'utf8')
    expect(/export \{[^}]*\bapply\b/.test(text), 'lib/index.js must export apply')
  } else {
    expect(typeof host.apply === 'function', 'lib/index.js must export apply')
  }
  const patch = readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')
  expect(patch.includes(`name: ${manifest.name}`), 'cordis.patch.yml must insert a row named after the package')
}
if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`)
  process.exit(1)
}
console.log('✓ bundle contract holds')
