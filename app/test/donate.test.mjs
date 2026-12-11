
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import qrcode from 'qrcode-generator'
import jsQR from 'jsqr'

const here = dirname(fileURLToPath(import.meta.url))
const APP_DIR = join(here, '..')
const PORT_HTTP = 4895
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  [${extra}]`}`)
  if (!ok) failures++
}

{
  const addr = 'bc1qexample00000000000000000000000000000000000'
  const uri = `bitcoin:${addr}`
  const qr = qrcode(0, 'M')
  qr.addData(uri)
  qr.make()
  const n = qr.getModuleCount()
  let dark = 0
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) dark++
  check('QR encodes the bitcoin: URI into a valid, non-trivial matrix',
    n >= 21 && n <= 45 && dark > n * n * 0.15 && dark < n * n * 0.85, `modules=${n} dark=${dark}`)
  const quiet = 4, size = n + quiet * 2
  const px = new Uint8ClampedArray(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = y - quiet, c = x - quiet
      const isDark = (r >= 0 && r < n && c >= 0 && c < n) ? qr.isDark(r, c) : false
      const lum = isDark ? 0 : 255
      const i = (y * size + x) * 4
      px[i] = lum; px[i + 1] = lum; px[i + 2] = lum; px[i + 3] = 255
    }
  }
  const decoded = jsQR(px, size, size)
  check('the QR a wallet would scan decodes back to the exact bitcoin: URI',
    !!decoded && decoded.data === uri, decoded ? `decoded="${decoded.data}"` : 'no decode')
}

const srv = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let file = join(APP_DIR, p === '/' ? 'index.html' : p)
  if (p === '/app.js') file = join(APP_DIR, 'dist', 'app.js')
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(data)
  } catch { res.writeHead(404); res.end() }
})
await new Promise((r) => srv.listen(PORT_HTTP, '127.0.0.1', r))

const profile = mkdtempSync(join(tmpdir(), 'ks-donate-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/bin/chromium',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})
const p = await ctx.newPage()
p.on('dialog', (d) => d.accept())
await p.addInitScript(() => {
  window.__paypalRenders = []
  window.__donationRenders = []
  window.paypal = {
    HostedButtons: (opts) => ({
      render: (el) => {
        window.__paypalRenders.push(opts.hostedButtonId)
        const d = document.createElement('div')
        d.id = 'paypal-mock-btn'
        d.textContent = 'PayPal (mock)'
        el.appendChild(d)
        return Promise.resolve()
      },
    }),
  }
  window.PayPal = {
    Donation: {
      Button: (opts) => ({
        render: (target) => {
          window.__donationRenders.push(opts)
          const el = typeof target === 'string' ? document.querySelector(target) : target
          const d = document.createElement('div')
          d.id = 'paypal-donation-mock-btn'
          d.textContent = 'Donate with PayPal (mock)'
          el.appendChild(d)
          return Promise.resolve()
        },
      }),
    },
  }
})

async function openDonate() {
  await p.locator('#keychip').click()
  await p.locator('#dd-donate').click()
  await p.locator('#donate-modal').waitFor({ state: 'visible' })
}

try {
  await p.goto(`http://127.0.0.1:${PORT_HTTP}/`)
  await p.locator('#ob-create').click()
  await p.locator('#ob-continue').click()
  await p.locator('#keychip code').waitFor()

  await p.locator('#keychip').click()
  const menuText = await p.locator('#keychip + ul').textContent()
  check('the key menu has a Network section with Relays and Donate',
    /Network/.test(menuText) && /⚙ Relays/.test(menuText) && /💛 Donate/.test(menuText), menuText)

  await p.unrouteAll()
  await p.route('**/donate.json', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ paypal: '', btc: '' }),
  }))
  await p.locator('#dd-donate').click()
  await p.locator('#donate-modal').waitFor({ state: 'visible' })
  check('with an empty donate.json the modal says no addresses are configured yet',
    (await p.locator('#donate-empty').isVisible()) === true &&
    (await p.locator('#donate-paypal-row').isVisible()) === false &&
    (await p.locator('#donate-btc-row').isVisible()) === false)
  await p.locator('#donate-modal .btn-close').click()
  await p.waitForTimeout(400)

  await p.unrouteAll()
  await p.route('**/donate.json', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ paypal: 'https://www.paypal.me/keyslots', btc: 'bc1qexample00000000000000000000000000000000000' }),
  }))
  await openDonate()
  check('with addresses configured, the PayPal and Bitcoin rows appear',
    (await p.locator('#donate-paypal-row').isVisible()) === true &&
    (await p.locator('#donate-btc-row').isVisible()) === true)
  check('the PayPal link is shown and points at the configured URL',
    (await p.locator('#donate-paypal-link').textContent()).includes('paypal.me/keyslots') &&
    (await p.locator('#donate-paypal-link').getAttribute('href')) === 'https://www.paypal.me/keyslots')
  check('the BTC address is shown',
    (await p.locator('#donate-btc-addr').textContent()).startsWith('bc1qexample'))
  check('the BTC address has a QR code (a scalable SVG with content, for wallet cameras)',
    (await p.locator('#donate-btc-qr svg').count()) === 1 &&
    (await p.locator('#donate-btc-qr svg').getAttribute('viewBox')) !== null &&
    ((await p.locator('#donate-btc-qr svg path').getAttribute('d')) || '').length > 50)
  check('the "not configured" note is gone', (await p.locator('#donate-empty').isVisible()) === false)

  await p.locator('#donate-btc-copy').click()
  let flash = ''
  for (let i = 0; i < 40; i++) {
    flash = await p.locator('#donate-btc-copy').textContent()
    if (flash === '✓') break
    await new Promise((r) => setTimeout(r, 100))
  }
  check('the BTC copy button reports the copy (✓ flash)', flash === '✓')
  await p.locator('#donate-modal .btn-close').click()
  await p.waitForTimeout(400)

  await p.unrouteAll()
  await p.route('**/donate.json', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      paypal: { clientId: 'TEST-CLIENT-ID', hostedButtonId: 'TEST-BTN-123', currency: 'EUR', disableFunding: ['venmo'] },
      btc: 'bc1qtest00000000000000000000000000000000000',
    }),
  }))
  await openDonate()
  let btnVisible = false
  for (let i = 0; i < 40; i++) {
    btnVisible = await p.locator('#paypal-mock-btn').isVisible().catch(() => false)
    if (btnVisible) break
    await new Promise((r) => setTimeout(r, 100))
  }
  check('with an object paypal config, the hosted button renders (not the link row)',
    btnVisible &&
    (await p.locator('#donate-paypal-row').isVisible()) === true &&
    (await p.locator('#donate-paypal-link-wrap').isVisible()) === false)
  check('the app calls HostedButtons with the configured hostedButtonId',
    (await p.evaluate(() => window.__paypalRenders)).includes('TEST-BTN-123'))
  check('the BTC row is still shown alongside the hosted button',
    (await p.locator('#donate-btc-row').isVisible()) === true)

  await p.locator('#donate-modal .btn-close').click()
  await p.waitForTimeout(400)
  await p.unrouteAll()
  await p.route('**/donate.json', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      paypal: {
        env: 'production',
        hosted_button_id: 'YAJVJ67FQFNA2',
        image: { src: 'https://www.paypalobjects.com/en_US/i/btn/btn_donate_LG.gif', alt: 'Donate with PayPal button', title: 'PayPal' },
      },
      btc: 'bc1qdonate0000000000000000000000000000000000',
    }),
  }))
  await openDonate()
  let donBtnVisible = false
  for (let i = 0; i < 40; i++) {
    donBtnVisible = await p.locator('#paypal-donation-mock-btn').isVisible().catch(() => false)
    if (donBtnVisible) break
    await new Promise((r) => setTimeout(r, 100))
  }
  check('with a hosted_button_id paypal config, the classic donate button renders (not the link row)',
    donBtnVisible &&
    (await p.locator('#donate-paypal-row').isVisible()) === true &&
    (await p.locator('#donate-paypal-link-wrap').isVisible()) === false)
  check('the app calls Donation.Button with the configured hosted_button_id + env',
    (await p.evaluate(() => window.__donationRenders)).some((o) => o.hosted_button_id === 'YAJVJ67FQFNA2' && o.env === 'production'))
  check('the BTC row is still shown alongside the donate button',
    (await p.locator('#donate-btc-row').isVisible()) === true)
} finally {
  await ctx.close().catch(() => {})
  srv.close()
  try { rmSync(profile, { recursive: true, force: true }) } catch { }
}

if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1) }
console.log('\nall donate checks passed')
process.exit(0)
