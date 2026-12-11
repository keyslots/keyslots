import { spawn } from 'node:child_process'
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }

const here = dirname(fileURLToPath(import.meta.url))
const relayDir = join(here, '..')
const relayMjs = join(relayDir, 'src', 'relay.mjs')

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})

function runUntilListening(scriptPath, port, dataDir, waitMs = 10000) {
  return new Promise((resolve) => {
    const env = { ...process.env,
      KEYSLOTS_RELAY_HOST: '127.0.0.1', KEYSLOTS_RELAY_PORT: String(port),
      KEYSLOTS_RELAY_DATA: dataDir, KEYSLOTS_RELAY_POW_BITS: '8' }
    const child = spawn(process.execPath, [scriptPath], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let done = false
    const finish = (timedOut) => {
      if (done) return
      done = true
      try { child.kill('SIGKILL') } catch { }
      resolve({ out, timedOut })
    }
    const timer = setTimeout(() => finish(true), waitMs)
    child.stdout.on('data', (d) => {
      out += d.toString()
      if (out.includes('listening')) { clearTimeout(timer); finish(false) }
    })
    child.stderr.on('data', (d) => { out += d.toString() })
    child.on('exit', () => { clearTimeout(timer); finish(true) })
  })
}

const base = mkdtempSync(join(tmpdir(), 'ks-entry-test-'))
try {
  {
    const { out, timedOut } = await runUntilListening(relayMjs, await freePort(), join(base, 'data-direct'))
    check('entry runs from its real path', !timedOut && /listening/.test(out))
  }
  {
    const link = join(base, 'staging-link')
    symlinkSync(relayDir, link)
    const script = join(link, 'src', 'relay.mjs')
    const { out, timedOut } = await runUntilListening(script, await freePort(), join(base, 'data-link'))
    check('entry runs through a symlinked path (the deployed case)', !timedOut && /listening/.test(out))
    if (timedOut) console.log('      (child output was:\n' + out.split('\n').map((l) => '        ' + l).join('\n'))
  }
  {
    const link = join(base, 'staging-link2')
    symlinkSync(relayDir, link)
    const env = { ...process.env,
      KEYSLOTS_RELAY_HOST: '127.0.0.1', KEYSLOTS_RELAY_PORT: String(await freePort()),
      KEYSLOTS_RELAY_DATA: join(base, 'data-rel'), KEYSLOTS_RELAY_POW_BITS: '8' }
    const child = spawn(process.execPath, ['src/relay.mjs'], { cwd: link, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let ok = false
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { }; resolve() }, 10000)
      child.stdout.on('data', (d) => {
        out += d.toString()
        if (out.includes('listening')) { ok = true; clearTimeout(timer); try { child.kill('SIGKILL') } catch { }; resolve() }
      })
      child.stderr.on('data', (d) => { out += d.toString() })
      child.on('exit', () => { clearTimeout(timer); resolve() })
    })
    check('entry runs from a relative path through a symlink', ok)
  }
} finally {
  rmSync(base, { recursive: true, force: true })
}

if (failures) { console.log(`${failures} FAILURE(S)`); process.exit(1) }
console.log('ALL PASS')
