
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from '../relay/node_modules/ws/index.js'

let failures = 0
const check = (name, cond, extra = '') => {
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond || !extra ? '' : '  [' + extra + ']'))
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const bin = process.argv[2] || join(import.meta.dirname, 'target/release/keyslots-relay')
if (!existsSync(bin)) { console.log(`FAIL  binary not found: ${bin}`); process.exit(1) }

async function spawnRelay(env, port) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ks-deploy-'))
  const child = spawn(bin, [], {
    env: { ...process.env, KEYSLOTS_RELAY_PORT: String(port), KEYSLOTS_RELAY_DATA: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  const up = await new Promise((res) => {
    const t = setInterval(() => {
      if (/listening/.test(log)) { clearInterval(t); res(true) }
    }, 100)
    setTimeout(() => { clearInterval(t); res(false) }, 5000)
  })
  if (!up) { console.log('FAIL  rust relay did not start:', log.slice(-300)); child.kill('SIGTERM'); process.exit(1) }
  return {
    ws: `ws://127.0.0.1:${port}`,
    dataDir,
    stop: async () => { child.kill('SIGTERM'); await sleep(200); rmSync(dataDir, { recursive: true, force: true }) },
  }
}
const closeCode = (ws, ms = 3000) => new Promise((res) => {
  const t = setTimeout(() => res(0), ms)
  ws.on('close', (code) => { clearTimeout(t); res(code) })
})
const opened = (ws, ms = 3000) => new Promise((res) => {
  const t = setTimeout(() => res(false), ms)
  ws.on('open', () => { clearTimeout(t); res(true) })
  ws.on('close', () => { clearTimeout(t); res(false) })
})

{
  const rel = await spawnRelay({ KEYSLOTS_RELAY_HOST: '127.0.0.1', KEYSLOTS_RELAY_MAX_PAYLOAD: String(64 * 1024), KEYSLOTS_RELAY_MAX_VIOLATIONS: '1' }, 4781)
  try {
    const w = new WebSocket(`${rel.ws}/keyslots-00000000000000000000000000000000`)
    await opened(w)
    w.send('x'.repeat(256 * 1024))
    const code = await closeCode(w)
    check('loopback-bound relay accepts a client', true)
    check('an oversized message closes as 1009 (message too big)', code === 1009, `close=${code}`)
    const w2 = new WebSocket(`${rel.ws}/keyslots-00000000000000000000000000000000`)
    const code2 = await closeCode(w2)
    check('an oversized message counts as a violation (next connection 4403)', code2 === 4403, `close=${code2}`)
  } finally { await rel.stop() }
}

{
  const rel = await spawnRelay({
    KEYSLOTS_RELAY_HOST: '127.0.0.1',
    KEYSLOTS_RELAY_TRUST_PROXY: '1',
    KEYSLOTS_RELAY_MAX_VIOLATIONS: '2',
  }, 4782)
  try {
    const as = (ip) => ip
      ? new WebSocket(`${rel.ws}/keyslots-00000000000000000000000000000000`, { headers: { 'x-real-ip': ip } })
      : new WebSocket(`${rel.ws}/keyslots-00000000000000000000000000000000`)
    for (let i = 0; i < 2; i++) {
      const w = as('203.0.113.7')
      await opened(w)
      w.send('this is not json')
      await sleep(150)
      w.close()
    }
    const w3 = as('203.0.113.7')
    const banned = await closeCode(w3)
    check('with trust-proxy the REAL client IP is banned (close 4403)', banned === 4403, `close=${banned}`)
    const w4 = as(null)
    const proxyOk = await opened(w4)
    check('...while the proxy address itself is not banned', proxyOk)
    w4.close()
    await sleep(100)
    const bans = JSON.parse(readFileSync(join(rel.dataDir, 'blocked.json'), 'utf8'))
    check('the ban list holds the real client IP, not the proxy',
      !!bans['203.0.113.7'] && !bans['127.0.0.1'], JSON.stringify(bans))
  } finally { await rel.stop() }
}

{
  const rel = await spawnRelay({ KEYSLOTS_RELAY_HOST: '127.0.0.1', KEYSLOTS_RELAY_MAX_VIOLATIONS: '2' }, 4783)
  try {
    const as = (ip) => new WebSocket(`${rel.ws}/keyslots-00000000000000000000000000000000`,
      ip ? { headers: { 'x-real-ip': ip } } : undefined)
    for (let i = 0; i < 2; i++) {
      const w = as('203.0.113.7')
      await opened(w)
      w.send('this is not json')
      await sleep(150)
      w.close()
    }
    const w3 = as('203.0.0.99')
    const code3 = await closeCode(w3)
    const w4 = as(null)
    const code4 = await closeCode(w4)
    check('without the flag, X-Real-IP is ignored (violations charge the socket)',
      code3 === 4403 && code4 === 4403, `code3=${code3} code4=${code4}`)
  } finally { await rel.stop() }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\ndeploy-hardening checks all passed')
process.exit(failures ? 1 : 0)
