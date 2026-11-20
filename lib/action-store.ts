import type { Queued } from './client'

export type RejectedAction = { entry: Queued; reason: string; acknowledged: boolean }
type Stored = { account: string; entry: Queued; order?: number; rejection?: RejectedAction }
let order = 0
const nextOrder = () => order = Math.max(order+1,Date.now()*1000)

let database: Promise<IDBDatabase> | undefined
function openStore() {
  database ??= new Promise<IDBDatabase>((resolve,reject) => {
    const request = indexedDB.open('pik-actions',1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('actions',{ keyPath:['account','entry.id'] }).createIndex('account','account')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }).catch(error => { database=undefined; throw error })
  return database
}

async function store<T>(mode: IDBTransactionMode, run: (table: IDBObjectStore) => IDBRequest<T>) {
  const db = await openStore()
  return new Promise<T>((resolve,reject) => {
    const tx = db.transaction('actions',mode)
    const request = run(tx.objectStore('actions'))
    tx.oncomplete = () => resolve(request.result)
    tx.onabort = () => reject(tx.error)
    tx.onerror = () => reject(tx.error)
  })
}

export async function loadActions(account: string, prefix: string) {
  let keys: string[] = []
  try { keys = Object.keys(localStorage).filter(key => key.startsWith(prefix) && key!==prefix+'selected') } catch {}
  for (const key of keys) {
    let entry: Queued | null = null
    try { entry = JSON.parse(localStorage.getItem(key) ?? 'null') } catch { continue }
    if (!entry?.id) continue
    const old = entry
    await store('readwrite',table => {
      const present = table.get([account,old.id])
      present.onsuccess = () => {
        if (!present.result) table.put({ account,entry:old,order:nextOrder() } satisfies Stored)
      }
      return present
    })
    try { localStorage.removeItem(key) } catch {}
  }
  const rows: Stored[] = await store('readonly',table => table.index('account').getAll(account))
  return {
    pending: rows.filter(row => !row.rejection).sort((a,b) => a.entry.tappedAt-b.entry.tappedAt || (a.order??0)-(b.order??0)).map(row => row.entry),
    rejected: rows.flatMap(row => row.rejection ? [row.rejection] : []).sort((a,b) => b.entry.tappedAt-a.entry.tappedAt),
  }
}

export async function saveAction(account: string, entry: Queued) {
  await store('readwrite',table => table.put({ account,entry,order:nextOrder() } satisfies Stored))
}

export async function completeAction(account: string, entry: Queued, reason?: string) {
  if (reason) await store('readwrite',table => table.put({
    account,entry,rejection:{ entry,reason,acknowledged:false },
  } satisfies Stored))
  else await store('readwrite',table => table.delete([account,entry.id]))

}

export async function acknowledgeAction(account: string, rejection: RejectedAction) {
  await store('readwrite',table => table.put({account, entry:rejection.entry,rejection:{...rejection,acknowledged:true}} satisfies Stored))
}
