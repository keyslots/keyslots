
import { chromium } from 'playwright-core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const APP = 'file://' + join(here, '..', 'index.html')
const d = mkdtempSync(join(tmpdir(), 'ks-clip-'))

let passed = 0
const check = (name, ok) => {
  if (!ok) { console.error(`FAIL  ${name}`); process.exit(1) }
  passed++
  console.log(`PASS  ${name}`)
}

const ctx = await chromium.launchPersistentContext(d, {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
  headless: true,
})
const p = await ctx.newPage()

await p.goto(APP)
await p.locator('#ob-create').click()
await p.locator('#ob-phrase').waitFor()
const phrase = (await p.locator('#ob-phrase').textContent()).trim()
await p.locator('#ob-continue').click()
await p.locator('#keychip code').waitFor()

await p.evaluate(() => {
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
  window.__copied = []
  const orig = document.execCommand.bind(document)
  document.execCommand = (cmd, ...rest) => {
    if (cmd === 'copy') {
      window.__copied.push(window.getSelection().toString())
      return true
    }
    return orig(cmd, ...rest)
  }
})

await p.locator('#keychip').click()
await p.locator('#dd-phrase').click()
await p.locator('#phrase-modal').waitFor({ state: 'visible' })
await p.locator('#dd-phrase-copy').click()
await p.waitForFunction(() => window.__copied.length >= 1, null, { timeout: 4000 })

check('with the Clipboard API gone, copy still works via the legacy fallback',
  (await p.evaluate(() => window.__copied[0])) === phrase)
check('the button reports success honestly',
  (await p.locator('#dd-phrase-copy').textContent()).includes('copied ✓'))

await ctx.close()
rmSync(d, { recursive: true, force: true })
console.log(`\nall ${passed} clipboard checks passed`)
process.exit(0)
