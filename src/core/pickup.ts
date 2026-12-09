/**
 * 采收日当班领用：采收区来源、领取资格、班次、清单准备范围、离线发放与上线迟到记录。
 *
 * 纯领域逻辑，不依赖 React / IndexedDB / 网络，便于独立单测。
 */

export type PickupScope = 'list' | 'sources';

export const PICKUP_SCOPE_LABEL: Record<PickupScope, string> = {
  list: '仅清单',
  sources: '清单 + 来源图',
};

/** 采收区资料状态：已确认才可发；未确认既不是零库存，也不可领。 */
export type AreaStatus = 'confirmed' | 'unconfirmed';

/** 已确认采收区一区恰好 15 件可发物。 */
export const CONFIRMED_AREA_UNITS = 15;

export interface HarvestArea {
  id: string;
  name: string;
  status: AreaStatus;
  /** 仅已确认区才有件数；未确认区为 null，UI 不得把它渲染成 0 或可领。 */
  unitCount: number | null;
  /** 来源图版本，用于核对来源材料是否与库存一致。 */
  sourceRev: string;
}

export const HARVEST_AREAS: HarvestArea[] = [
  {
    id: 'AREA-A',
    name: '东一采收区',
    status: 'confirmed',
    unitCount: CONFIRMED_AREA_UNITS,
    sourceRev: 'rev-2026-10-12-A',
  },
  {
    id: 'AREA-C',
    name: '西三采收区',
    status: 'confirmed',
    unitCount: CONFIRMED_AREA_UNITS,
    sourceRev: 'rev-2026-10-12-C',
  },
  {
    id: 'AREA-B',
    name: '西二采收区',
    status: 'unconfirmed',
    unitCount: null,
    sourceRev: 'rev-pending',
  },
];

export function getArea(id: string): HarvestArea | undefined {
  return HARVEST_AREAS.find((a) => a.id === id);
}

export function confirmedAreas(): HarvestArea[] {
  return HARVEST_AREAS.filter((a) => a.status === 'confirmed');
}

/** 一个可发物：采收区 + 区内序号 1..15。 */
export interface PickupUnit {
  id: string;
  areaId: string;
  seq: number;
  /** 来源图标注的货位，如 A-03。 */
  label: string;
}

/** 确定性地生成某已确认区的 15 件可发物。 */
export function unitsForArea(areaId: string): PickupUnit[] {
  const area = getArea(areaId);
  if (!area || area.status !== 'confirmed') return [];
  const prefix = area.id === 'AREA-A' ? 'A' : area.id === 'AREA-C' ? 'C' : 'X';
  const out: PickupUnit[] = [];
  for (let seq = 1; seq <= CONFIRMED_AREA_UNITS; seq++) {
    out.push({
      id: `${areaId}-U${String(seq).padStart(3, '0')}`,
      areaId,
      seq,
      label: `${prefix}-${String(seq).padStart(2, '0')}`,
    });
  }
  return out;
}

/** 来源图材料：每个已确认区一张，带版本与件数；未确认区没有来源图。 */
export interface SourceDoc {
  areaId: string;
  rev: string;
  unitCount: number;
  /** 用可核验的坐标摘要代表整张来源图，避免夹具携带真实图片。 */
  checksum: string;
  capturedAt: string;
  byteSize: number;
}

export function buildSourceDoc(areaId: string): SourceDoc | null {
  const area = getArea(areaId);
  if (!area || area.status !== 'confirmed' || area.unitCount == null) return null;
  const units = unitsForArea(areaId);
  const checksum = `${areaId}|${area.sourceRev}|${units.map((u) => u.id).join(',')}`;
  return {
    areaId,
    rev: area.sourceRev,
    unitCount: area.unitCount,
    checksum,
    capturedAt: '2026-10-12 06:40',
    byteSize: new TextEncoder().encode(checksum + area.name).byteLength,
  };
}

// ---------- 领取资格 ----------

export type EligibilityState = 'eligible' | 'wrong-area' | 'inactive' | 'unknown';

export interface EligibilityCheck {
  gardener: string;
  bedCode: string;
  areaId: string;
  state: EligibilityState;
  reason: string;
}

/** 车位号 → 采收区：每 60 畦一个区，与园务台分区口径一致。 */
const BEDS_PER_ZONE = 60;

export function areaOfBed(bedId: number): string {
  if (bedId <= BEDS_PER_ZONE) return 'AREA-A';
  if (bedId <= 2 * BEDS_PER_ZONE) return 'AREA-B';
  return 'AREA-C';
}

export function bedCodeOf(bedId: number): string {
  const zone = Math.floor((bedId - 1) / BEDS_PER_ZONE) + 1;
  const idx = ((bedId - 1) % BEDS_PER_ZONE) + 1;
  return `Z${zone}-${String(idx).padStart(2, '0')}`;
}

/**
 * 值日员核对领取资格：登记过的「在畦」成员且所在畦属于本采收区。
 * - 未知身份：查无此园友。
 * - 已交还（存在 return 事件）：不在畦，不具资格。
 */
export function checkEligibility(
  gardener: string,
  bedId: number,
  areaId: string,
  ownership: { holder: string; returnedDay: number | null } | undefined,
): EligibilityCheck {
  const bedCode = bedCodeOf(bedId);
  if (!ownership || ownership.holder !== gardener) {
    return { gardener, bedCode, areaId, state: 'unknown', reason: '该身份在此畦无登记，无法确认领取资格' };
  }
  if (ownership.returnedDay != null) {
    return { gardener, bedCode, areaId, state: 'inactive', reason: '该畦已交还，当前不在畦' };
  }
  if (areaOfBed(bedId) !== areaId) {
    return {
      gardener,
      bedCode,
      areaId,
      state: 'wrong-area',
      reason: `${bedCode} 属于 ${areaOfBed(bedId)}，与所领 ${areaId} 不一致`,
    };
  }
  return { gardener, bedCode, areaId, state: 'eligible', reason: `在畦成员，所属 ${areaId} 与领取区一致` };
}

// ---------- 当班批次与发件 ----------

export interface PickupUnitRecord {
  unitId: string;
  areaId: string;
  gardener: string;
  bedCode: string;
  at: number;
}

/** 一次发放只能针对同一采收区；已发出的件永不二次发放。 */
export type PickupRejectReason = 'not-prepared' | 'no-source' | 'area-unconfirmed' | 'area-mismatch' | 'ineligible' | 'unit-taken';

export interface PickupRequest {
  unitId: string;
  areaId: string;
  gardener: string;
  bedId: number;
}

/** 发件前的资格证据：值日员核对过资格与来源后的结果。 */
export interface PickupEvidence {
  bedCode: string;
  eligible: boolean;
  /** 发放时来源材料在位（仅清单范围也必须已准备清单）。 */
  prepared: boolean;
}

export interface PickupVerdict {
  request: PickupRequest;
  status: 'ok' | 'rejected';
  reason?: PickupRejectReason;
  note: string;
}

export interface ShiftBatchState {
  shiftId: string;
  scope: PickupScope;
  prepared: boolean;
  preparedAt: number | null;
  /** 只发清单时来源图材料不存在；发来源图范围时两区来源图都在。 */
  sourcePresent: boolean;
}

export function judgePickup(
  req: PickupRequest,
  batch: ShiftBatchState,
  issued: ReadonlyMap<string, PickupUnitRecord>,
  evidence: PickupEvidence,
): PickupVerdict {
  const area = getArea(req.areaId);
  if (!batch.prepared || !evidence.prepared) {
    return { request: req, status: 'rejected', reason: 'not-prepared', note: '本班尚未准备清单，不能办理发放' };
  }
  if (!area || area.status !== 'confirmed' || area.unitCount == null) {
    return { request: req, status: 'rejected', reason: 'area-unconfirmed', note: '采收区资料未确认：不可发放，也不按零库存处理' };
  }
  if (batch.scope === 'sources' && !batch.sourcePresent) {
    return { request: req, status: 'rejected', reason: 'no-source', note: '本班按来源图范围准备，但来源材料缺失' };
  }
  if (!evidence.eligible) {
    return { request: req, status: 'rejected', reason: 'ineligible', note: '领取资格未通过（须在畦且与采收区一致）' };
  }
  if (!unitsForArea(req.areaId).some((u) => u.id === req.unitId)) {
    return { request: req, status: 'rejected', reason: 'area-mismatch', note: '清单中无此件（采收区或序号不匹配）' };
  }
  if (issued.has(req.unitId)) {
    return { request: req, status: 'rejected', reason: 'unit-taken', note: '该件已发出，不能重复发放' };
  }
  return { request: req, status: 'ok', note: `发放 ${req.unitId} 给 ${req.gardener}（${evidence.bedCode}）` };
}

// ---------- 上线同步迟到记录 ----------

export interface LateRecord {
  id: string;
  areaId: string;
  unitId: string;
  gardener: string;
  bedCode: string;
  previousShiftId: string;
  recordedAt: number;
}

export interface ShiftSpan {
  shiftId: string;
  from: number;
  to: number;
  /** 上一班的班次 ID；收到带该 ID 的记录即为迟到记录。 */
  previousShiftId: string;
}

export interface SyncOutcome {
  /** 归档到上一班迟到记录（不进入本班发件集合）。 */
  archived: LateRecord[];
  /** 与本班已发件同件（或重复事件）→ 去重丢弃，不重复发放。 */
  deduped: LateRecord[];
  /** 不属于上一班且非本班重复的异常记录，单独列出备查。 */
  rejectedForeign: LateRecord[];
  /** 迟到记录指向本班的件（只标记、不改本班记录），用于核对「迟到数据不改本班」。 */
  touchedLocalUnits: string[];
}

/**
 * 接收上一班迟到记录：
 * - 与本班本地已发记录同件 → 去重丢弃（确认不重复发放）。
 * - 归属上一班（previousShiftId 与上一班一致）→ 归档为迟到记录，绝不写回本班发件集合。
 * - 记在他班窗口、又不属于上一班的 → 拒收备查。
 */
export function reconcileLate(
  incoming: LateRecord[],
  localIssued: ReadonlyMap<string, PickupUnitRecord>,
  shift: ShiftSpan,
  archivedIds: ReadonlySet<string> = new Set(),
): SyncOutcome {
  const archived: LateRecord[] = [];
  const deduped: LateRecord[] = [];
  const rejectedForeign: LateRecord[] = [];
  const touchedLocalUnits: string[] = [];
  const seen = new Set<string>();
  for (const rec of incoming) {
    if (seen.has(rec.id) || archivedIds.has(rec.id)) {
      deduped.push(rec);
      continue;
    }
    seen.add(rec.id);
    if (localIssued.has(rec.unitId)) {
      deduped.push(rec);
      touchedLocalUnits.push(rec.unitId);
      continue;
    }
    const isPreviousShift = rec.previousShiftId === shift.previousShiftId;
    if (!isPreviousShift) {
      rejectedForeign.push(rec);
      continue;
    }
    archived.push(rec);
  }
  return { archived, deduped, rejectedForeign, touchedLocalUnits };
}

/** 本班发件集合指纹：比对同步前后是否被迟到记录改动。 */
export function fingerprintIssued(issued: ReadonlyMap<string, PickupUnitRecord>): string {
  const parts = [...issued.values()].sort((a, b) => a.unitId.localeCompare(b.unitId)).map((r) => `${r.unitId}:${r.gardener}`);
  return parts.join(';');
}

/** 同步前快照比对的结论：每次同步前取一份指纹，同步后必须相等。 */
export interface ImmutableCheck {
  before: string;
  after: string;
  unchanged: boolean;
}

export function compareImmutable(before: string, after: string): ImmutableCheck {
  return { before, after, unchanged: before === after };
}
