import type { OverlayEvent } from './types';

const DB_NAME = 'garden-desk-db';
const STORE = 'kv';
const EVENTS_KEY = 'overlay-events-v1';
const META_KEY = 'meta-v1';

export interface PersistedMeta {
  updatedAt: number;
  eventCount: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export async function loadEvents(): Promise<OverlayEvent[]> {
  try {
    const rows = await tx('readonly', (s) => s.get(EVENTS_KEY));
    return Array.isArray(rows) ? (rows as OverlayEvent[]) : [];
  } catch {
    return [];
  }
}

export async function saveEvents(events: OverlayEvent[]): Promise<void> {
  await tx('readwrite', (s) => s.put(events, EVENTS_KEY));
  const meta: PersistedMeta = { updatedAt: Date.now(), eventCount: events.length };
  await tx('readwrite', (s) => s.put(meta, META_KEY));
}

export async function clearEvents(): Promise<void> {
  await tx('readwrite', (s) => s.delete(EVENTS_KEY));
}
