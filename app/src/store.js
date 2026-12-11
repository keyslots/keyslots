const DB_NAME = 'keyslots'
const STORE = 'records'
const INIT_STORE = 'inits'
const VERSION = 2

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'hash' })
      }
      if (!db.objectStoreNames.contains(INIT_STORE)) {
        db.createObjectStore(INIT_STORE, { keyPath: 'hash' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

const asReq = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result)
  r.onerror = () => reject(r.error)
})

export async function allRecords() {
  const db = await openDB()
  return asReq(db.transaction(STORE).objectStore(STORE).getAll())
}

export async function getRecord(hash) {
  const db = await openDB()
  return asReq(db.transaction(STORE).objectStore(STORE).get(hash))
}

export async function saveRecord(record) {
  const db = await openDB()
  const tx = db.transaction(STORE, 'readwrite')
  tx.objectStore(STORE).put(record)
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
}

export async function deleteRecord(hash) {
  const db = await openDB()
  const tx = db.transaction([STORE, INIT_STORE], 'readwrite')
  tx.objectStore(STORE).delete(hash)
  tx.objectStore(INIT_STORE).delete(hash)
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
}


export async function saveInit(init) {
  const db = await openDB()
  const tx = db.transaction(INIT_STORE, 'readwrite')
  tx.objectStore(INIT_STORE).put(init)
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
}

export async function getInit(hash) {
  const db = await openDB()
  return asReq(db.transaction(INIT_STORE).objectStore(INIT_STORE).get(hash))
}

export async function allInits() {
  const db = await openDB()
  return asReq(db.transaction(INIT_STORE).objectStore(INIT_STORE).getAll())
}

const PHRASE_KEY = 'keyslots.phrase'

export function loadPhrase() {
  try { return localStorage.getItem(PHRASE_KEY) || null } catch { return null }
}
export function savePhrase(phrase) {
  try { localStorage.setItem(PHRASE_KEY, phrase) } catch { }
}
export function clearPhrase() {
  try { localStorage.removeItem(PHRASE_KEY) } catch { }
}
