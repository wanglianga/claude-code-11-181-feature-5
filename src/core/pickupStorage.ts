/**
 * 当班领用的本地持久化：独立 IndexedDB 库。
 *
 * - 清单（准备范围、已发件、迟到归档、本班元数据）存 `kv`；
 * - 来源图材料存独立的 `sources` store；
 * - 仅准备清单时不写来源图，因此「清单」与「清单 + 来源图」两种范围占用的本地空间不同；
 * - 可用性必须显式可测：indexedDB 不可用时返回 false，UI 拒绝准备（不得静默只存内存）。
 */

const DB_NAME = 'garden-pickup-db';
const DB_VERSION = 1;
const LIST_STORE = 'kv';
const SOURCE_STORE = 'sources';
const LIST_KEY = 'shift-pickup-v1';

export type StoredScope = 'list' | 'sources';

export interface StoredUnitRecord {
  unitId: string;
  areaId: string;
  gardener: string;
  bedCode: string;
  at: number;
}

export interface StoredLateRecord {
  id: string;
  areaId: string;
  unitId: string;
  gardener: string;
  bedCode: string;
  previousShiftId: string;
  recordedAt: number;
}

export interface StoredPickupState {
  shiftId: string;
  scope: StoredScope | null;
  preparedAt: number | null;
  records: StoredUnitRecord[];
  late: StoredLateRecord[];
}

export interface StoredSourceDoc {
  areaId: string;
  rev: string;
  unitCount: number;
  checksum: string;
  capturedAt: string;
  byteSize: number;
  payload: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let availability: Promise<boolean> | null = null;

/** 显式探测 IndexedDB：不可用（隐私模式 / 权限被禁）时 UI 必须拒绝准备。 */
export function pickupStorageAvailable(): Promise<boolean> {
  if (availability) return availability;
  availability = new Promise<boolean>((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(false);
        return;
      }
      const probe = indexedDB.open(`${DB_NAME}-probe`, 1);
      probe.onupgradeneeded = () => {
        if (!probe.result.objectStoreNames.contains('p')) probe.result.createObjectStore('p');
      };
      probe.onsuccess = () => {
        probe.result.close();
        try {
          indexedDB.deleteDatabase(`${DB_NAME}-probe`);
        } catch {
          /* 忽略清理失败 */
        }
        resolve(true);
      };
      probe.onerror = () => resolve(false);
      probe.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  return availability;
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB 不可用'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(LIST_STORE)) db.createObjectStore(LIST_STORE);
      if (!db.objectStoreNames.contains(SOURCE_STORE)) db.createObjectStore(SOURCE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(storeName, mode);
        const req = fn(t.objectStore(storeName));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

/** 原子写：清单与来源图同一次事务提交，避免冷重开出现「清单在、来源图半写」。 */
async function writeAll(
  state: StoredPickupState,
  sources: StoredSourceDoc[] | null,
): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction([LIST_STORE, SOURCE_STORE], 'readwrite');
    t.objectStore(LIST_STORE).put(state, LIST_KEY);
    const so = t.objectStore(SOURCE_STORE);
    so.clear();
    if (sources) {
      for (const doc of sources) so.put(doc, doc.areaId);
    }
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export async function loadPickupState(): Promise<StoredPickupState | null> {
  try {
    const row = await tx<StoredPickupState | undefined>(LIST_STORE, 'readonly', (s) => s.get(LIST_KEY));
    return row ?? null;
  } catch {
    return null;
  }
}

export async function loadSourceDocs(): Promise<StoredSourceDoc[]> {
  try {
    const rows = await tx<StoredSourceDoc[]>(SOURCE_STORE, 'readonly', (s) => s.getAll());
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

export async function saveListOnly(state: StoredPickupState): Promise<void> {
  await writeAll(state, null);
}

export async function saveWithSources(state: StoredPickupState, sources: StoredSourceDoc[]): Promise<void> {
  await writeAll(state, sources);
}

export async function clearPickup(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction([LIST_STORE, SOURCE_STORE], 'readwrite');
      t.objectStore(LIST_STORE).clear();
      t.objectStore(SOURCE_STORE).clear();
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } catch {
    /* 忽略 */
  }
}

/** 估算规则串的字节数：清单与来源图分别核对本地空间占用。 */
export function bytesOf(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return 0;
  }
}
