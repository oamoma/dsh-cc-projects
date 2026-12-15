// Build both halves of the plugin with esbuild.
//   lib/index.js   Host half: ESM for Node; every bare import stays external and resolves inside the running dsh.
//   lib/client.js  Client half: one CommonJS closure registered with the Web UI's module loader. Only the modules
//                  the shell seeds may stay external; everything else is bundled in.
import { build } from 'esbuild'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLATFORM_MODULES } from './platform.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const id = manifest.name

const isPlatform = specifier => PLATFORM_MODULES.some(name => specifier === name || specifier === `${name}/client`)

rmSync(resolve(root, 'lib'), { recursive: true, force: true })

await build({
  absWorkingDir: root,
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  logLevel: 'info',
})

const stylesheet = readFileSync(resolve(root, 'src/client/styles.css'), 'utf8')

await build({
  absWorkingDir: root,
  entryPoints: ['src/client/index.ts'],
  outfile: 'lib/client.js',
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2023',
  jsx: 'automatic',
  minify: true,
  sourcemap: true,
  logLevel: 'info',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.css': 'text' },
  plugins: [{
    name: 'dsh-client-externals',
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, (args) => {
        if (isPlatform(args.path)) return { path: args.path, external: true }
        if (args.path.startsWith('@deepseek-ai/')) {
          return { errors: [{ text: `client bundle purity: "${args.path}" is not a platform module; import it as a type only and collaborate through cordis services` }] }
        }
        return null
      })
    },
  }],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory:require=>{var module={exports:{}};var exports=module.exports;` },
  footer: { js: `;return module.exports},meta:()=>({stylesheets:{"src/client/styles.css":{text:()=>${JSON.stringify(stylesheet)}}}})});` },
})
