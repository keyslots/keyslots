import { sign, verify, getPublicKey, hashes } from '@noble/ed25519'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

hashes.sha512 = sha512

const here = dirname(fileURLToPath(import.meta.url))
const KEY_DIR = join(homedir(), '.keyslots')
const KEY_FILE = join(KEY_DIR, 'release.key')
const COVERAGE = [
  'dist/app.js',
  'index.html',
  'vendor/bootstrap.bundle.min.js',
  'vendor/bootstrap.min.css',
]

const enc = new TextEncoder()
const toHex = (bytes) => [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('')
const fromHex = (hex) => Uint8Array.from(hex.replace(/\s+/g, '').match(/.{2}/g), (b) => parseInt(b, 16))

export function canonicalize(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalize(value[k]))
      .join(',') + '}'
  }
  return JSON.stringify(value)
}

function loadPrivKey() {
  const hex = process.env.KEYSLOTS_RELEASE_KEY || (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : '')
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error(
      'no release key: set $KEYSLOTS_RELEASE_KEY or run `node release.mjs keygen` ' +
      `(writes ${KEY_FILE})`)
  }
  return fromHex(hex)
}

function keygen() {
  const priv = crypto.getRandomValues(new Uint8Array(32))
  const pub = getPublicKey(priv)
  mkdirSync(KEY_DIR, { recursive: true })
  writeFileSync(KEY_FILE, toHex(priv) + '\n', { mode: 0o600 })
  console.log('release key written to', KEY_FILE, '(chmod 600 — never commit it)')
  console.log('')
  console.log('Pin these in src/build-info.js:')
  console.log('  RELEASE_KEY_PUB = "' + toHex(pub) + '"')
  console.log('  RELEASE_KEY_FP  = "' + toHex(pub).slice(0, 16) + '"')
}

function buildManifest(version) {
  const priv = loadPrivKey()
  const pub = getPublicKey(priv)
  const files = {}
  for (const rel of COVERAGE) {
    const p = join(here, rel)
    if (!existsSync(p)) throw new Error(`manifest: missing ${rel} (build the app first: npm run build)`)
    files[rel] = toHex(sha256(readFileSync(p)))
  }
  const manifest = {
    v: version,
    t: new Date().toISOString(),
    key: toHex(pub),
    fp: toHex(pub).slice(0, 16),
    files,
  }
  return manifest
}

function makeManifest() {
  const version = process.env.KEYSLOTS_RELEASE ||
    process.env.RELEASE_VERSION ||
    git_short_sha() || 'dev'
  const manifest = buildManifest(version)
  const canonical = canonicalize(manifest)
  const sig = sign(sha256(enc.encode(canonical)), loadPrivKey())
  const dir = join(here, 'releases', version)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'MANIFEST.json'), canonical)
  writeFileSync(join(dir, 'MANIFEST.json.sig'), toHex(sig) + '\n')
  writeFileSync(join(here, 'releases', 'latest'), version + '\n')
  console.log(`manifest for ${version}: ${COVERAGE.length} files, signed with fp ${manifest.fp}`)
  console.log('  ' + join('releases', version, 'MANIFEST.json'))
}

function git_short_sha() {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: here }).toString().trim()
  } catch { return '' }
}

function verifyVersion(version) {
  const dir = join(here, 'releases', version)
  const canonical = readFileSync(join(dir, 'MANIFEST.json'), 'utf8')
  const sig = fromHex(readFileSync(join(dir, 'MANIFEST.json.sig'), 'utf8').trim())
  const m = JSON.parse(canonical)
  const okSig = verify(sig, sha256(enc.encode(canonical)), fromHex(m.key))
  let okFiles = true
  for (const [rel, want] of Object.entries(m.files)) {
    const p = join(here, rel)
    const got = existsSync(p) ? toHex(sha256(readFileSync(p))) : '(missing)'
    const ok = got === want
    okFiles = okFiles && ok
    console.log(`  ${ok ? 'OK  ' : 'BAD '} ${rel}`)
  }
  console.log(`signature: ${okSig ? 'OK' : 'BAD'}   files: ${okFiles ? 'match' : 'MISMATCH'}`)
  return okSig && okFiles
}

const [,, cmd, arg] = process.argv
switch (cmd) {
  case 'keygen': keygen(); break
  case 'manifest': makeManifest(); break
  case 'verify':
    if (!arg) { console.error('usage: node release.mjs verify <version>'); process.exit(2) }
    process.exit(verifyVersion(arg) ? 0 : 1)
    break
  default:
    console.error('usage: node release.mjs <keygen|manifest|verify <version>>')
    process.exit(2)
}
