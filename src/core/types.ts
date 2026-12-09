// 核心领域类型：畦 × 日期 × 三类位置（观察 / 代做 / 实做）

export type SlotType = 'observe' | 'delegate' | 'actual';

export const SLOT_TYPES: SlotType[] = ['observe', 'delegate', 'actual'];

export const SLOT_LABEL: Record<SlotType, string> = {
  observe: '观察',
  delegate: '代做',
  actual: '实做',
};

export const SLOT_SHORT: Record<SlotType, string> = {
  observe: '观',
  delegate: '代',
  actual: '实',
};

/** 园区规模常量 */
export const ZONE_COUNT = 8;
export const BEDS_PER_ZONE = 60;
export const BED_COUNT = ZONE_COUNT * BEDS_PER_ZONE; // 480 畦
export const DAY_COUNT = 60; // 60 天
/** 关账列：季节第 31 天（index 30），该列所有畦的三类位置只读 */
export const CLOSE_DAY_INDEX = 30;
/** 应用内模拟“今天”的季节下标（确定性，便于复算与回放） */
export const DEFAULT_TODAY_INDEX = 42;
/** 季节起点：2026-09-01 */
export const SEASON_START = new Date(2026, 8, 1);

export function bedZone(bedId: number): number {
  return Math.floor((bedId - 1) / BEDS_PER_ZONE) + 1;
}

export function bedCode(bedId: number): string {
  const zone = bedZone(bedId);
  const idx = ((bedId - 1) % BEDS_PER_ZONE) + 1;
  return `Z${zone}-${String(idx).padStart(2, '0')}`;
}

export function slotKey(bedId: number, day: number, slot: SlotType): string {
  return `${bedId}|${day}|${slot}`;
}

export function cellKey(bedId: number, day: number): string {
  return `${bedId}|${day}`;
}

export function parseSlotKey(key: string): { bedId: number; day: number; slot: SlotType } {
  const [bedId, day, slot] = key.split('|');
  return { bedId: Number(bedId), day: Number(day), slot: slot as SlotType };
}

export function isClosedDay(day: number): boolean {
  return day === CLOSE_DAY_INDEX;
}

export function dayToDate(day: number): Date {
  const d = new Date(SEASON_START);
  d.setDate(d.getDate() + day);
  return d;
}

export function formatDay(day: number): string {
  const d = dayToDate(day);
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

export function formatDayFull(day: number): string {
  const d = dayToDate(day);
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')} 周${week}`;
}

/** 一条位置上的有效记录（基线或叠加事件投影后） */
export interface SlotView {
  text: string;
  /** 业务发生时间（毫秒） */
  at: number;
  tabId: string;
  source: 'baseline' | 'overlay';
  opId?: string;
  /** 补录归属的原始日期下标；未补录时等于所在列 */
  noteDay?: number;
}

export interface BaselineOwnership {
  holder: string;
  claimedDay: number;
  returnedDay: number | null;
}

/** 叠加层事件：全部可序列化、可回放 */
export type OverlayEvent =
  | {
      kind: 'register';
      id: string;
      opId: string;
      bedId: number;
      day: number;
      slot: SlotType;
      text: string;
      at: number;
      tabId: string;
      gardener: string;
      noteDay: number;
    }
  | {
      kind: 'claim' | 'return';
      id: string;
      opId: string;
      bedId: number;
      day: number;
      at: number;
      tabId: string;
      gardener: string;
    };

export type RejectReason = 'closed' | 'concurrent' | 'own-conflict';

export interface PasteCellPlan {
  bedId: number;
  day: number;
  slot: SlotType;
  text: string;
}

export interface PasteCellVerdict extends PasteCellPlan {
  status: 'ok' | 'conflict' | 'rejected';
  reason?: RejectReason;
  current?: SlotView | null;
}

export interface TodoCounters {
  observe: number;
  delegate: number;
  actual: number;
  total: number;
}

export interface TodoReport {
  zones: Record<number, TodoCounters>;
  garden: TodoCounters;
  /** 待办明细（可定位到畦日） */
  items: Array<{ bedId: number; day: number; missing: SlotType[] }>;
}
