/**
 * Unified collection API. Every business collection lives under
 * users/{uid}/{collection}. This module hides whether we're talking to real
 * Firestore or the localStorage mock so the services layer stays simple.
 */
import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  deleteDoc,
  getDocs,
  getDocFromCache,
  writeBatch,
  type DocumentReference,
  type WriteBatch,
} from 'firebase/firestore';
import { db, USE_MOCK } from './config';
import { mockDb } from './mock';

export type CollectionName =
  | 'parties'
  | 'bondTypes'
  | 'purchases'
  | 'sales'
  | 'cashTransactions'
  | 'ledgerEntries'
  | 'monthlyClosings'
  | 'settings'
  | 'fileAccounts'
  | 'expenseCategories'
  | 'expenses'
  | 'stockAdjustments'
  | 'partyAdjustments'
  | 'openingBalances'
  // --- Ali Nawaz PDC module. Deliberately separate collections so the cheque /
  // double-entry ledger data never mixes with the bond-trading records above.
  | 'pdcParties'
  | 'pdcLedgers'
  | 'pdcBanks'
  | 'pdcBankAccounts'
  | 'pdcCheques'
  | 'pdcTransactions'
  | 'pdcLedger'
  | 'pdcMovements'
  | 'pdcAllocations'
  | 'pdcAudit'
  | 'pdcSettings';

function path(uid: string, name: CollectionName) {
  return collection(db!, 'users', uid, name);
}

/**
 * Firestore rejects fields whose value is `undefined` (e.g. an optional `note`
 * or `phone` left blank). Recursively drop those keys before writing.
 */
function stripUndefined<T>(obj: T): T {
  if (Array.isArray(obj)) return obj.map(stripUndefined) as any;
  if (obj && typeof obj === 'object') {
    const out: any = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      out[k] = v && typeof v === 'object' ? stripUndefined(v) : v;
    }
    return out;
  }
  return obj;
}

/**
 * Offline-first saving. Firestore's write promise settles only when the SERVER
 * has the data — with no internet, never — so a save must not wait on it.
 * What a save does wait for is the DEVICE: `confirm` reads the record back
 * from the on-device store, and Firestore runs that read only after the write
 * has been stored, so an entry is never lost by closing the app straight after
 * saving. Syncing to the cloud then happens by itself, quietly.
 */
export async function afterWrite(write: Promise<void>, confirm: () => Promise<unknown>): Promise<void> {
  write.catch((e) => console.error('Firestore write failed', e));
  await confirm().catch(() => {});
}
const storedOnDevice = (ref: DocumentReference) => () => getDocFromCache(ref);

/**
 * Writes that belong together — an entry's ledger lines, its cheque, the entry
 * itself and its audit line — collected and saved in ONE batch: all saved or
 * none, so a half-saved entry can never reach the books. Each save gets its
 * own collector, so two saves never mix.
 */
export function writeSet(uid: string) {
  const ops: Array<{ ref: DocumentReference; apply: (b: WriteBatch) => void }> = [];
  return {
    set<T extends { id: string }>(name: CollectionName, data: T) {
      if (USE_MOCK) { ops.push({ ref: null as any, apply: () => mockDb.set(uid, name, data as any) }); return; }
      const ref = doc(db!, 'users', uid, name, data.id);
      const clean = stripUndefined(data) as any;
      ops.push({ ref, apply: (b) => b.set(ref, clean, { merge: true }) });
    },
    remove(name: CollectionName, id: string) {
      if (USE_MOCK) { ops.push({ ref: null as any, apply: () => mockDb.remove(uid, name, id) }); return; }
      const ref = doc(db!, 'users', uid, name, id);
      ops.push({ ref, apply: (b) => b.delete(ref) });
    },
    /** Firestore caps a batch at 500 writes; only a very large set goes in parts. */
    async save() {
      if (USE_MOCK) { ops.forEach((o) => o.apply(null as any)); return; }
      for (let i = 0; i < ops.length; i += 450) {
        const part = ops.slice(i, i + 450);
        const batch = writeBatch(db!);
        part.forEach((o) => o.apply(batch));
        await afterWrite(batch.commit(), storedOnDevice(part[part.length - 1].ref));
      }
    },
  };
}

export function subscribeCollection<T>(
  uid: string,
  name: CollectionName,
  cb: (rows: T[]) => void
): () => void {
  if (USE_MOCK) {
    return mockDb.subscribe(uid, name, (docs) => cb(docs as T[]));
  }
  return onSnapshot(path(uid, name), (snap) => {
    cb(snap.docs.map((d) => ({ id: d.id, ...d.data() })) as T[]);
  });
}

export async function upsertDoc<T extends { id: string }>(
  uid: string,
  name: CollectionName,
  data: T
): Promise<void> {
  if (USE_MOCK) {
    mockDb.set(uid, name, data as any);
    return;
  }
  const ref = doc(db!, 'users', uid, name, data.id);
  await afterWrite(setDoc(ref, stripUndefined(data) as any, { merge: true }), storedOnDevice(ref));
}

export async function removeDoc(
  uid: string,
  name: CollectionName,
  id: string
): Promise<void> {
  if (USE_MOCK) {
    mockDb.remove(uid, name, id);
    return;
  }
  const ref = doc(db!, 'users', uid, name, id);
  await afterWrite(deleteDoc(ref), storedOnDevice(ref));
}

export async function listOnce<T>(uid: string, name: CollectionName): Promise<T[]> {
  if (USE_MOCK) return mockDb.list(uid, name) as T[];
  const snap = await getDocs(path(uid, name));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })) as T[];
}

/** Bulk import used by Excel migration. */
export async function bulkUpsert<T extends { id: string }>(
  uid: string,
  name: CollectionName,
  rows: T[]
): Promise<void> {
  if (USE_MOCK) {
    rows.forEach((r) => mockDb.set(uid, name, r as any));
    return;
  }
  // Firestore batches cap at 500 ops.
  for (let i = 0; i < rows.length; i += 450) {
    const batch = writeBatch(db!);
    let last!: DocumentReference;
    rows.slice(i, i + 450).forEach((r) => {
      last = doc(db!, 'users', uid, name, r.id);
      batch.set(last, stripUndefined(r) as any, { merge: true });
    });
    await afterWrite(batch.commit(), storedOnDevice(last));
  }
}
