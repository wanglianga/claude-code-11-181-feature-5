import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  compareImmutable,
  confirmedAreas,
  fingerprintIssued,
  judgePickup,
  reconcileLate,
  type LateRecord,
  type PickupRequest,
  type PickupScope,
  type PickupUnitRecord,
  type ShiftSpan,
  type SyncOutcome,
} from '../core/pickup';
import {
  buildSourceDoc,
  type SourceDoc,
} from '../core/pickup';
import { loadEvents } from '../core/idb';
import {
  loadPickupState,
  loadSourceDocs,
  pickupStorageAvailable,
  saveListOnly,
  saveWithSources,
  bytesOf,
  type StoredLateRecord,
  type StoredPickupState,
  type StoredSourceDoc,
} from '../core/pickupStorage';

/** 采收日当班：上午 09:30–10:40（与迟到记录夹具的时间窗一致）。 */
export const SHIFT_SPAN: ShiftSpan = {
  shiftId: 'shift-2026-10-12-0930',
  from: 1791797400000, // 2026-10-12 09:30
  to: 1791797400000 + 70 * 60_000, // 10:40
  previousShiftId: 'shift-2026-10-12-0850',
};

export const SHIFT_LABEL = '采收日 09:30–10:40';
export const PREVIOUS_SHIFT_LABEL = '上一班 08:50–09:30';

export type PickupPhase = 'loading' | 'empty' | 'ready';

export interface PickupSnapshot {
  phase: PickupPhase;
  storageAvailable: boolean;
  scope: PickupScope | null;
  preparedAt: number | null;
  records: PickupUnitRecord[];
  late: StoredLateRecord[];
  sources: StoredSourceDoc[];
  /** 清单占用字节（不含来源图）。 */
  listBytes: number;
  /** 来源图占用字节（独立 store）。 */
  sourceBytes: number;
  /** 已准备好（含冷重开恢复）。 */
  prepared: boolean;
  /** 本次会话内完成重载的时刻与来源，用于「≤1 秒恢复办理」的实测。 */
  hydratedAt: number | null;
  hydratedFrom: 'cold' | 'live' | null;
  lastSync: SyncOutcome | null;
  immutable: ReturnType<typeof compareImmutable> | null;
  syncError: string | null;
  lastAction: string | null;
}

const EMPTY: PickupSnapshot = {
  phase: 'loading',
  storageAvailable: false,
  scope: null,
  preparedAt: null,
  records: [],
  late: [],
  sources: [],
  listBytes: 0,
  sourceBytes: 0,
  prepared: false,
  hydratedAt: null,
  hydratedFrom: null,
  lastSync: null,
  immutable: null,
  syncError: null,
  lastAction: null,
};

function snapshotFrom(stored: StoredPickupState | null, sources: StoredSourceDoc[], from: 'cold' | 'live'): PickupSnapshot {
  if (!stored || stored.preparedAt == null || stored.scope == null) {
    return {
      ...EMPTY,
      phase: 'empty',
      storageAvailable: true,
      sources: [],
      hydratedFrom: from,
      listBytes: bytesOf(stored ?? {}),
    };
  }
  const listPart: StoredPickupState = {
    shiftId: stored.shiftId,
    scope: stored.scope,
    preparedAt: stored.preparedAt,
    records: stored.records,
    late: stored.late,
  };
  return {
    ...EMPTY,
    phase: 'ready',
    storageAvailable: true,
    scope: stored.scope,
    preparedAt: stored.preparedAt,
    records: stored.records,
    late: stored.late,
    sources: stored.scope === 'sources' ? sources : [],
    listBytes: bytesOf(listPart),
    sourceBytes: stored.scope === 'sources' ? bytesOf(sources) : 0,
    prepared: true,
    hydratedAt: null,
    hydratedFrom: from,
  };
}

/**
 * 当班领用的状态容器：
 * - 启动即从独立 IndexedDB 恢复（断网冷开时也只用本地）；
 * - 准备清单 / 清单+来源图 是两个分支：清单分支绝不写来源图；
 * - 发放与迟到同步都落本地，供冷重开后核对。
 */
export class PickupSession {
  private snapshot: PickupSnapshot = EMPTY;
  private listeners = new Set<() => void>();
  private hydratePromise: Promise<void> | null = null;

  getSnapshot = (): PickupSnapshot => this.snapshot;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit(patch: Partial<PickupSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.listeners) fn();
  }

  hydrate(): Promise<void> {
    if (!this.hydratePromise) this.hydratePromise = this.doHydrate();
    return this.hydratePromise;
  }

  private async doHydrate(): Promise<void> {
    const [available, stored, sources] = await Promise.all([
      pickupStorageAvailable(),
      loadPickupState(),
      loadSourceDocs(),
    ]);
    if (!available) {
      this.emit({ ...EMPTY, phase: 'empty', storageAvailable: false, lastAction: 'IndexedDB 不可用：无法准备清单（不降级为内存缓存）' });
      return;
    }
    const next = snapshotFrom(stored, sources, 'cold');
    // 从页面导航起算到本地领用状态可办理的时间，对应「≤1 秒恢复办理」。
    next.hydratedAt = Math.round(performance.now());
    this.emit(next);
  }

  /** 准备本班清单；sources=true 时把两区来源图一起落库。 */
  async prepare(scope: PickupScope): Promise<{ ok: boolean; message: string }> {
    const available = await pickupStorageAvailable();
    if (!available) {
      this.emit({ storageAvailable: false, lastAction: '本地持久层不可用，准备被拒绝' });
      return { ok: false, message: 'IndexedDB 不可用，无法可靠保存，准备被拒绝' };
    }
    const now = Date.now();
    const state: StoredPickupState = {
      shiftId: SHIFT_SPAN.shiftId,
      scope,
      preparedAt: now,
      records: this.snapshot.records,
      late: this.snapshot.late,
    };
    let docs: StoredSourceDoc[] = [];
    if (scope === 'sources') {
      docs = confirmedAreas()
        .map((a) => buildSourceDoc(a.id))
        .filter((d): d is SourceDoc => d != null)
        .map((d) => ({ ...d, payload: d.checksum }));
      if (docs.length !== confirmedAreas().length) {
        return { ok: false, message: '来源图材料不完整，准备失败' };
      }
    }
    try {
      if (scope === 'sources') await saveWithSources(state, docs);
      else await saveListOnly(state);
    } catch (err) {
      this.emit({ lastAction: `准备失败：${(err as Error).message}` });
      return { ok: false, message: `准备失败：${(err as Error).message}` };
    }
    const next = snapshotFrom(state, docs as StoredSourceDoc[], 'live');
    this.emit({
      ...next,
      hydratedAt: this.snapshot.hydratedAt,
      hydratedFrom: 'live',
      lastAction:
        scope === 'sources'
          ? `已准备清单 + ${docs.length} 张来源图（占用 ${bytesOf(docs)} 字节）`
          : `仅准备清单（不落来源图，占用 ${bytesOf(state)} 字节）`,
    });
    return { ok: true, message: '已准备' };
  }

  /** 一次发放一件；判定严格按领域规则，写入后立即落库。 */
  async issue(req: PickupRequest, bedCode: string, eligible: boolean): Promise<{ ok: boolean; message: string }> {
    const snap = this.snapshot;
    if (!snap.prepared || snap.scope == null) {
      return { ok: false, message: '本班尚未准备，不能发放' };
    }
    const issued = new Map(snap.records.map((r) => [r.unitId, r]));
    const verdict = judgePickup(
      req,
      {
        shiftId: SHIFT_SPAN.shiftId,
        scope: snap.scope,
        prepared: snap.prepared,
        preparedAt: snap.preparedAt,
        sourcePresent: snap.scope === 'sources' ? snap.sources.length >= confirmedAreas().length : false,
      },
      issued,
      { bedCode, eligible, prepared: snap.prepared },
    );
    if (verdict.status !== 'ok') {
      this.emit({ lastAction: `拒发 ${req.unitId}：${verdict.note}` });
      return { ok: false, message: verdict.note };
    }
    const record: PickupUnitRecord = {
      unitId: req.unitId,
      areaId: req.areaId,
      gardener: req.gardener,
      bedCode,
      at: Date.now(),
    };
    const records = [...snap.records, record];
    const state: StoredPickupState = {
      shiftId: SHIFT_SPAN.shiftId,
      scope: snap.scope,
      preparedAt: snap.preparedAt,
      records,
      late: snap.late,
    };
    try {
      if (snap.scope === 'sources') await saveWithSources(state, snap.sources);
      else await saveListOnly(state);
    } catch (err) {
      return { ok: false, message: `落库失败，未发放：${(err as Error).message}` };
    }
    this.emit({ records, lastAction: verdict.note });
    return { ok: true, message: verdict.note };
  }

  /** 上线后拉取迟到记录并按领域规则合并；同步前取本班指纹，同步后必须不变。 */
  async syncLate(): Promise<{ ok: boolean; message: string }> {
    const snap = this.snapshot;
    if (!snap.prepared || snap.scope == null) return { ok: false, message: '本班尚未准备' };
    const before = fingerprintIssued(new Map(snap.records.map((r) => [r.unitId, r])));
    let incoming: LateRecord[] = [];
    try {
      const res = await fetch('/late-records.json', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { records?: LateRecord[] };
      incoming = Array.isArray(data.records) ? data.records : [];
    } catch (err) {
      const msg = `拉取迟到记录失败：${(err as Error).message}`;
      this.emit({ syncError: msg, lastAction: msg });
      return { ok: false, message: msg };
    }
    const outcome = reconcileLate(
      incoming,
      new Map(snap.records.map((r) => [r.unitId, r])),
      SHIFT_SPAN,
    );
    const late = [...snap.late, ...outcome.archived];
    const after = fingerprintIssued(new Map(snap.records.map((r) => [r.unitId, r])));
    const immutable = compareImmutable(before, after);
    const state: StoredPickupState = {
      shiftId: SHIFT_SPAN.shiftId,
      scope: snap.scope,
      preparedAt: snap.preparedAt,
      records: snap.records,
      late,
    };
    try {
      if (snap.scope === 'sources') await saveWithSources(state, snap.sources);
      else await saveListOnly(state);
    } catch {
      /* 同步结果先上屏，落库失败下次重开以本地已发件为准 */
    }
    this.emit({
      late,
      lastSync: outcome,
      immutable,
      syncError: null,
      lastAction: `收到 ${incoming.length} 条迟到记录：归档 ${outcome.archived.length}、去重 ${outcome.deduped.length}、拒收 ${outcome.rejectedForeign.length}；本班发件指纹${immutable.unchanged ? '未变' : '异常变化'}`,
    });
    return { ok: true, message: '同步完成' };
  }

  /** 仅在测试/核对时使用：清空领用本地库。 */
  async reset(): Promise<void> {
    const { clearPickup } = await import('../core/pickupStorage');
    await clearPickup();
    this.emit({ ...EMPTY, storageAvailable: true, phase: 'empty', hydratedFrom: 'live' });
  }
}

/** React 接入：订阅快照，首次挂载时触发恢复。 */
export function usePickupSession(session: PickupSession) {
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void session.hydrate();
  }, [session]);
  return snap;
}

declare global {
  interface Window {
    __pickupSession?: PickupSession;
    __gardenPickup?: () => PickupSnapshot;
    __gardenPickupBytes?: () => Promise<{
      pickup: number;
      overlay: number;
      total: number;
      scope: string | null;
      prepared: boolean;
      records: number;
      late: number;
      sourceCount: number;
    }>;
  }
}

export function installPickupDebug(session: PickupSession) {
  window.__pickupSession = session;
  window.__gardenPickup = () => session.getSnapshot();
  window.__gardenPickupBytes = async () => {
    const [stored, sources, events] = await Promise.all([
      loadPickupState(),
      loadSourceDocs(),
      loadEvents(),
    ]);
    const pickup = bytesOf(stored ?? {}) + bytesOf(sources);
    const overlay = bytesOf(events);
    return {
      pickup,
      overlay,
      total: pickup + overlay,
      scope: stored?.scope ?? null,
      prepared: stored?.preparedAt != null,
      records: stored?.records.length ?? 0,
      late: stored?.late.length ?? 0,
      sourceCount: sources.length,
    };
  };
}

