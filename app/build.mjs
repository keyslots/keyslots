import { build } from 'esbuild'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

await build({
  entryPoints: [join(here, 'src/app.js')],
  bundle: true,
  format: 'iife',
  target: ['es2020'],
  outfile: join(here, 'dist/app.js'),
  sourcemap: false,
  minify: false,
  logLevel: 'info',
})

const out = join(here, 'dist/app.js')
const src = readFileSync(out, 'utf8')
const cleaned = src.split('\n')
  .filter((l) => !/^\s*\/\/ (node_modules\/|src\/|\.\.\/)[^\s]*\.(js|mjs)\s*$/.test(l))
  .join('\n')
writeFileSync(out, cleaned)
