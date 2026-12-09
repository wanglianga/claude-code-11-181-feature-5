import {
  BED_COUNT,
  BEDS_PER_ZONE,
  CLOSE_DAY_INDEX,
  DAY_COUNT,
  SLOT_TYPES,
  SEASON_START,
  ZONE_COUNT,
  bedZone,
  slotKey,
  type BaselineOwnership,
  type SlotType,
  type SlotView,
} from './types';
import { mulberry32 } from './rng';

/** 固定种子：任意标签页、任意时刻生成的基线完全一致 */
export const BASELINE_SEED = 20260901;

const GARDENERS = [
  '林畦',
  '沈青',
  '赵圃',
  '周荷',
  '吴秧',
  '郑篱',
  '冯藤',
  '陈种',
  '褚根',
  '卫蔓',
  '蒋芽',
  '韩苗',
];

const OBSERVE_TEXTS = ['叶面正常', '发现蚜虫', '土壤偏干', '新抽嫩梢', '有蜗牛痕迹', '长势良好', '叶斑少量', '需补支架'];
const DELEGATE_TEXTS = ['代浇水', '代除草', '代松土', '代追肥', '代修剪', '代巡看'];
const ACTUAL_TEXTS = ['已浇水20L', '已除草一垄', '已松土', '已追肥菜籽饼', '已修剪残枝', '已采收3.2kg', '已补苗4株'];

function pick<T>(rnd: () => number, arr: T[]): T {
  return arr[Math.floor(rnd() * arr.length)];
}

export interface Baseline {
  /** 基线只存有内容的位置，空位置不进 Map，控制内存占用 */
  slots: Map<string, SlotView>;
  ownership: Map<number, BaselineOwnership>;
  seasonStartAt: number;
}

/**
 * 合成 480 畦 × 60 天，每格含观察/代做/实做三类位置。
 * 数据稀疏存储（约 1/3 位置有内容），但每个格子都有三个可登记位置。
 */
export function generateBaseline(seed = BASELINE_SEED): Baseline {
  const rnd = mulberry32(seed);
  const slots = new Map<string, SlotView>();
  const ownership = new Map<number, BaselineOwnership>();
  const seasonStartAt = SEASON_START.getTime();
  const fillChance: Record<SlotType, number> = { observe: 0.55, delegate: 0.22, actual: 0.4 };

  // 固定遍历顺序，保证确定性
  for (let bedId = 1; bedId <= BED_COUNT; bedId++) {
    for (let day = 0; day < DAY_COUNT; day++) {
      for (const slot of SLOT_TYPES) {
        if (rnd() < fillChance[slot]) {
          const text =
            slot === 'observe'
              ? pick(rnd, OBSERVE_TEXTS)
              : slot === 'delegate'
                ? pick(rnd, DELEGATE_TEXTS)
                : pick(rnd, ACTUAL_TEXTS);
          const at =
            seasonStartAt +
            day * 86400_000 +
            SLOT_TYPES.indexOf(slot) * 3_600_000 +
            (bedId % 60) * 60_000;
          slots.set(slotKey(bedId, day, slot), {
            text,
            at,
            tabId: 'baseline',
            source: 'baseline',
            noteDay: day,
          });
        }
      }
    }
  }

  // 领畦基线：约 82% 已认领，其中约 12% 已交还
  for (let bedId = 1; bedId <= BED_COUNT; bedId++) {
    if (rnd() < 0.82) {
      const claimedDay = Math.floor(rnd() * 6);
      const returned = rnd() < 0.12;
      const returnedDay = returned ? 10 + Math.floor(rnd() * 20) : null;
      ownership.set(bedId, {
        holder: pick(rnd, GARDENERS),
        claimedDay,
        returnedDay,
      });
    }
  }

  return { slots, ownership, seasonStartAt };
}

/** 关账列（季节第 31 天）基线中保留若干历史记录，演示“关账前可写、关账后拒绝” */
export function baselineClosedColumnStats(baseline: Baseline): number {
  let n = 0;
  for (let bedId = 1; bedId <= BED_COUNT; bedId++) {
    for (const slot of SLOT_TYPES) {
      if (baseline.slots.has(slotKey(bedId, CLOSE_DAY_INDEX, slot))) n++;
    }
  }
  return n;
}

export function zoneOfBed(bedId: number): number {
  return bedZone(bedId);
}

export { GARDENERS, BEDS_PER_ZONE, ZONE_COUNT };
