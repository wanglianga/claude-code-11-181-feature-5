import {
  BED_COUNT,
  CLOSE_DAY_INDEX,
  DAY_COUNT,
  bedCode,
  bedZone,
  isClosedDay,
  parseSlotKey,
  slotKey,
  type OverlayEvent,
  type PasteCellPlan,
  type PasteCellVerdict,
  type RejectReason,
  type SlotType,
  type SlotView,
  type TodoCounters,
  type TodoReport,
} from './types';
import type { Baseline } from './baseline';

export interface OwnershipView {
  holder: string;
  claimedDay: number;
  returnedDay: number | null;
}

export interface OpSummary {
  opId: string;
  label: string;
  at: number;
  eventCount: number;
  kind: 'paste' | 'register' | 'claim' | 'return';
  tabId: string;
}

export interface EngineState {
  baseline: Baseline;
  events: OverlayEvent[];
  /** 基线 + 事件投影后的有效记录 */
  slots: Map<string, SlotView>;
  ownership: Map<number, OwnershipView>;
  ops: Map<string, OpSummary>;
  /** 单调版本号，每次变更递增，供 React/同步层使用 */
  version: number;
}

export interface ActorCtx {
  tabId: string;
  gardener: string;
  now: number;
  newId: () => string;
}

export function createEngineState(baseline: Baseline): EngineState {
  // 基线不可变：浅拷贝 Map、共享 SlotView 对象，避免每次重放复制数万个对象
  const slots = new Map<string, SlotView>(baseline.slots);
  const ownership = new Map<number, OwnershipView>();
  for (const [bedId, o] of baseline.ownership) {
    ownership.set(bedId, { ...o });
  }
  return { baseline, events: [], slots, ownership, ops: new Map(), version: 0 };
}

/** 从基线 + 全部叠加事件整体重放（撤销后的唯一事实来源） */
export function replay(baseline: Baseline, events: OverlayEvent[]): EngineState {
  const state = createEngineState(baseline);
  for (const e of events) applyEvent(state, e);
  state.version = events.length;
  return state;
}

function touchOp(state: EngineState, e: OverlayEvent, kind: OpSummary['kind'], label: string) {
  const existing = state.ops.get(e.opId);
  if (existing) {
    existing.eventCount += 1;
  } else {
    state.ops.set(e.opId, { opId: e.opId, label, at: e.at, eventCount: 1, kind, tabId: e.tabId });
  }
}

function applyEvent(state: EngineState, e: OverlayEvent): void {
  state.events.push(e);
  if (e.kind === 'register') {
    state.slots.set(slotKey(e.bedId, e.day, e.slot), {
      text: e.text,
      at: e.at,
      tabId: e.tabId,
      source: 'overlay',
      opId: e.opId,
      noteDay: e.noteDay,
    });
    touchOp(state, e, 'register', '登记');
  } else if (e.kind === 'claim') {
    state.ownership.set(e.bedId, { holder: e.gardener, claimedDay: e.day, returnedDay: null });
    touchOp(state, e, 'claim', '领畦');
  } else if (e.kind === 'return') {
    const cur = state.ownership.get(e.bedId);
    state.ownership.set(e.bedId, {
      holder: cur?.holder ?? e.gardener,
      claimedDay: cur?.claimedDay ?? e.day,
      returnedDay: e.day,
    });
    touchOp(state, e, 'return', '交还');
  }
}

export function getSlot(state: EngineState, bedId: number, day: number, slot: SlotType): SlotView | null {
  return state.slots.get(slotKey(bedId, day, slot)) ?? null;
}

/**
 * 关账规则：关账列（CLOSE_DAY_INDEX）的任何写入一律拒绝。
 * 该属性属于日期本身，不随登记/撤销变化 —— 撤销永远无法解开关账。
 */
export function canWriteDay(day: number): boolean {
  return !isClosedDay(day);
}

export interface RegisterPlan {
  bedId: number;
  day: number;
  slot: SlotType;
  text: string;
  noteDay: number;
}

export interface RegisterVerdict extends RegisterPlan {
  status: 'ok' | 'conflict' | 'rejected';
  reason?: RejectReason;
  current: SlotView | null;
}

/** 预演一次登记，不落盘 */
export function planRegister(state: EngineState, plan: RegisterPlan): RegisterVerdict {
  const current = getSlot(state, plan.bedId, plan.day, plan.slot);
  if (!canWriteDay(plan.day)) {
    return { ...plan, status: 'rejected', reason: 'closed', current };
  }
  if (current) {
    const reason: RejectReason = current.source === 'overlay' ? 'concurrent' : 'own-conflict';
    return { ...plan, status: 'conflict', reason, current };
  }
  return { ...plan, status: 'ok', current: null };
}

export function buildRegisterEvent(
  state: EngineState,
  plan: RegisterPlan,
  ctx: ActorCtx,
  opId = ctx.newId(),
): OverlayEvent {
  void state;
  return {
    kind: 'register',
    id: ctx.newId(),
    opId,
    bedId: plan.bedId,
    day: plan.day,
    slot: plan.slot,
    text: plan.text,
    at: ctx.now,
    tabId: ctx.tabId,
    gardener: ctx.gardener,
    noteDay: plan.noteDay,
  };
}

export function commitEvent(state: EngineState, e: OverlayEvent): void {
  applyEvent(state, e);
  state.version += 1;
}

/** 粘贴预演：32×24 等 TSV 展开后的逐格判定 */
export function planPaste(state: EngineState, cells: PasteCellPlan[]): PasteCellVerdict[] {
  // 同一次粘贴内部去重：后出现的格视为对前一格的覆盖候选
  const seen = new Map<string, number>();
  return cells.map((c, i) => {
    const key = slotKey(c.bedId, c.day, c.slot);
    const prev = seen.get(key);
    seen.set(key, i);
    const current = getSlot(state, c.bedId, c.day, c.slot);
    if (!canWriteDay(c.day)) {
      return { ...c, status: 'rejected', reason: 'closed', current };
    }
    if (current) {
      const reason: RejectReason = current.source === 'overlay' ? 'concurrent' : 'own-conflict';
      return { ...c, status: 'conflict', reason, current };
    }
    if (prev !== undefined) {
      return { ...c, status: 'conflict', reason: 'own-conflict', current };
    }
    return { ...c, status: 'ok', current: null };
  });
}

export interface PasteExecution {
  opId: string;
  events: OverlayEvent[];
  accepted: PasteCellVerdict[];
  rejected: PasteCellVerdict[];
  conflicts: PasteCellVerdict[];
}

/**
 * 执行一次粘贴：成功格共享同一个 opId（一批），拒绝格不产生事件，
 * 冲突格留给上层逐格处理（各自独立 op，可单独撤销）。
 */
export function executePaste(
  state: EngineState,
  verdicts: PasteCellVerdict[],
  ctx: ActorCtx,
  overrides: ReadonlySet<string> = new Set(),
): PasteExecution {
  const opId = ctx.newId();
  const events: OverlayEvent[] = [];
  const accepted: PasteCellVerdict[] = [];
  const rejected: PasteCellVerdict[] = [];
  const conflicts: PasteCellVerdict[] = [];
  const cellId = (v: PasteCellVerdict) => slotKey(v.bedId, v.day, v.slot);

  for (const v of verdicts) {
    if (v.status === 'rejected') {
      rejected.push(v);
      continue;
    }
    if (v.status === 'conflict' && !overrides.has(cellId(v))) {
      conflicts.push(v);
      continue;
    }
    // 冲突覆盖前再次核对最新状态（另一标签页可能刚写入）
    const latest = getSlot(state, v.bedId, v.day, v.slot);
    if (!canWriteDay(v.day)) {
      rejected.push({ ...v, status: 'rejected', reason: 'closed', current: latest });
      continue;
    }
    const e = buildRegisterEvent(
      state,
      { bedId: v.bedId, day: v.day, slot: v.slot, text: v.text, noteDay: v.day },
      ctx,
      opId,
    );
    commitEvent(state, e);
    events.push(e);
    accepted.push(v);
  }

  // 批次标签
  if (events.length > 0) {
    state.ops.get(opId)!.label = `粘贴批次（${events.length} 格）`;
    state.ops.get(opId)!.kind = 'paste';
  }
  return { opId, events, accepted, rejected, conflicts };
}

/** 冲突格逐格处理：独立 opId，撤销只影响这一格 */
export function resolveConflictOne(
  state: EngineState,
  v: PasteCellVerdict,
  ctx: ActorCtx,
): { event: OverlayEvent } | { skipped: true } {
  if (!canWriteDay(v.day)) return { skipped: true };
  const e = buildRegisterEvent(
    state,
    { bedId: v.bedId, day: v.day, slot: v.slot, text: v.text, noteDay: v.day },
    ctx,
  );
  commitEvent(state, e);
  state.ops.get(e.opId)!.label = `冲突覆盖 ${v.bedId}#${v.day}`;
  return { event: e };
}

/**
 * 操作级撤销：只移除属于该 op 的事件，然后从基线整体重放。
 * 其他标签页/其他 op 的并发实做原样保留；关账列没有事件可移除，关账状态不变。
 */
export function undoOp(state: EngineState, opId: string): EngineState {
  const summary = state.ops.get(opId);
  if (!summary) return state;
  const remaining = state.events.filter((e) => e.opId !== opId);
  const next = replay(state.baseline, remaining);
  return next;
}

export function listOps(state: EngineState): OpSummary[] {
  return [...state.ops.values()].sort((a, b) => b.at - a.at);
}

// ---------- 两级待办小计（可从相同有效记录独立复算） ----------

function emptyCounters(): TodoCounters {
  return { observe: 0, delegate: 0, actual: 0, total: 0 };
}

/**
 * 生效记录索引：每条记录按其归属日期（补录取 noteDay，否则取所在列）归位。
 * 单个 Set 覆盖全部有效记录，避免为 480 畦各建多个 Set 的上千次堆分配；
 * 补录到 D36、归属 D29 的记录只冲抵 D29，不冲抵 D36。
 */
type EffectiveKeyIndex = Set<string>;

const effectiveKeyCache = new WeakMap<Map<string, SlotView>, { version: number; index: EffectiveKeyIndex }>();

function getEffectiveKeys(state: EngineState): EffectiveKeyIndex {
  const cached = effectiveKeyCache.get(state.slots);
  if (cached && cached.version === state.version) return cached.index;
  const index: EffectiveKeyIndex = new Set();
  for (const [key, view] of state.slots) {
    const { bedId, day, slot } = parseSlotKey(key);
    index.add(slotKey(bedId, view.noteDay ?? day, slot));
  }
  effectiveKeyCache.set(state.slots, { version: state.version, index });
  return index;
}

/** 某畦某日某槽是否存在有效记录（补录按归属日期 noteDay 归位） */
function hasRecord(keys: EffectiveKeyIndex, bedId: number, day: number, slot: SlotType): boolean {
  return keys.has(slotKey(bedId, day, slot));
}

export interface TodoItemsOptions {
  bedFilter?: string;
  limit?: number;
}

/**
 * 两级小计（区级 → 全园），只产出计数器、不构建明细数组，
 * 避免 today 接近季末时一次性生成数万个临时待办对象。
 */
export function computeTodos(state: EngineState, todayIndex: number): TodoReport {
  const zones: Record<number, TodoCounters> = {};
  for (let z = 1; z <= 8; z++) zones[z] = emptyCounters();
  const garden = emptyCounters();
  const keys = getEffectiveKeys(state);
  const horizon = Math.min(todayIndex, DAY_COUNT - 1);

  for (let bedId = 1; bedId <= BED_COUNT; bedId++) {
    const zone = bedZone(bedId);
    for (let day = 0; day <= horizon; day++) {
      const hasObs = hasRecord(keys, bedId, day, 'observe');
      const hasAct = hasRecord(keys, bedId, day, 'actual');
      const hasDel = hasRecord(keys, bedId, day, 'delegate');
      if (!hasObs) {
        zones[zone].observe += 1;
        zones[zone].total += 1;
        garden.observe += 1;
        garden.total += 1;
      }
      if (!hasAct) {
        zones[zone].actual += 1;
        zones[zone].total += 1;
        garden.actual += 1;
        garden.total += 1;
      }
      if (hasDel && !hasAct) {
        zones[zone].delegate += 1;
        zones[zone].total += 1;
        garden.delegate += 1;
        garden.total += 1;
      }
    }
  }
  return { zones, garden, items: [] };
}

/** 按需构建待办明细：支持畦号过滤与条数上限，UI 只取需要的量 */
export function computeTodoItems(
  state: EngineState,
  todayIndex: number,
  opts: TodoItemsOptions = {},
): TodoReport['items'] {
  const keys = getEffectiveKeys(state);
  const horizon = Math.min(todayIndex, DAY_COUNT - 1);
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  const q = opts.bedFilter?.trim();
  const items: TodoReport['items'] = [];
  for (let bedId = 1; bedId <= BED_COUNT && items.length < limit; bedId++) {
    if (q && !bedCode(bedId).includes(q) && String(bedId) !== q) continue;
    for (let day = 0; day <= horizon; day++) {
      const hasObs = hasRecord(keys, bedId, day, 'observe');
      const hasAct = hasRecord(keys, bedId, day, 'actual');
      const hasDel = hasRecord(keys, bedId, day, 'delegate');
      const missing: SlotType[] = [];
      if (!hasObs) missing.push('observe');
      if (!hasAct) missing.push('actual');
      if (hasDel && !hasAct) missing.push('delegate');
      if (missing.length > 0) {
        items.push({ bedId, day, missing });
        if (items.length >= limit) break;
      }
    }
  }
  return items;
}

/** 独立复算路径：只依据有效 slot 记录逐条聚合，结果必须与 computeTodos 的全园行一致 */
export function recomputeGardenTotals(state: EngineState, todayIndex: number): TodoCounters {
  const totals = emptyCounters();
  const keys = getEffectiveKeys(state);
  const horizon = Math.min(todayIndex, DAY_COUNT - 1);
  for (let bedId = 1; bedId <= BED_COUNT; bedId++) {
    for (let day = 0; day <= horizon; day++) {
      if (!hasRecord(keys, bedId, day, 'observe')) totals.observe += 1;
      if (!hasRecord(keys, bedId, day, 'actual')) totals.actual += 1;
      if (hasRecord(keys, bedId, day, 'delegate') && !hasRecord(keys, bedId, day, 'actual'))
        totals.delegate += 1;
    }
  }
  totals.total = totals.observe + totals.delegate + totals.actual;
  return totals;
}

export { CLOSE_DAY_INDEX };
