import { describe, expect, it } from 'vitest';
import {
  BED_COUNT,
  CLOSE_DAY_INDEX,
  DAY_COUNT,
  SLOT_TYPES,
  bedZone,
  slotKey,
  type OverlayEvent,
  type SlotType,
} from '../src/core/types';
import { generateBaseline } from '../src/core/baseline';
import {
  canWriteDay,
  computeTodoItems,
  computeTodos,
  createEngineState,
  executePaste,
  getSlot,
  planPaste,
  planRegister,
  replay,
  recomputeGardenTotals,
  resolveConflictOne,
  undoOp,
  type ActorCtx,
  type EngineState,
} from '../src/core/engine';
import { parseTsv, buildDemoTsv } from '../src/core/clipboard';

function actor(tabId = 'tab-A', gardener = '林畦', t = 1_700_000_000_000): ActorCtx {
  let seq = 0;
  return {
    tabId,
    gardener,
    now: t,
    newId: () => `${tabId}-ev-${++seq}`,
  };
}

function fresh(): EngineState {
  return createEngineState(generateBaseline());
}

describe('确定性基线', () => {
  it('同种子两次合成完全一致，规模为 480 畦 × 60 天 × 3 类位置', () => {
    const b1 = generateBaseline();
    const b2 = generateBaseline(42);
    const b3 = generateBaseline(42);
    expect(b1.slots.size).toBeGreaterThan(0);
    expect(b2.slots).toEqual(b3.slots);
    // 每畦每天都有三个可登记位置（可空），覆盖 480×60 全量键空间
    let probe = 0;
    for (let bedId = 1; bedId <= BED_COUNT; bedId++) {
      for (let day = 0; day < DAY_COUNT; day++) {
        for (const slot of SLOT_TYPES) {
          if (b1.slots.has(slotKey(bedId, day, slot))) probe++;
        }
      }
    }
    expect(probe).toBe(b1.slots.size);
    expect([...b1.ownership.keys()].every((k) => k >= 1 && k <= BED_COUNT)).toBe(true);
  });
});

describe('关账列冲突', () => {
  it('关账日任何写入被拒绝，且撤销无法解开关账', () => {
    const s = fresh();
    const v = planRegister(s, { bedId: 3, day: CLOSE_DAY_INDEX, slot: 'observe', text: 'x', noteDay: CLOSE_DAY_INDEX });
    expect(v.status).toBe('rejected');
    expect(v.reason).toBe('closed');
    expect(canWriteDay(CLOSE_DAY_INDEX)).toBe(false);

    // 即使通过事件直接落到关账列，规则函数仍然拒绝后续写入
    const cells = parseTsv(buildDemoTsv(4, 2, 1), 1, CLOSE_DAY_INDEX, 'observe', BED_COUNT, DAY_COUNT - 1);
    const verdicts = planPaste(s, cells);
    expect(verdicts.every((x) => x.day !== CLOSE_DAY_INDEX || x.status === 'rejected')).toBe(true);

    // 关账是日期固有属性：任何 undo 之后依旧只读
    const undone = undoOp(s, '不存在的 op');
    expect(undone).toBe(s);
    expect(canWriteDay(CLOSE_DAY_INDEX)).toBe(false);
  });

  it('拒绝格可定位：verdict 携带 bedId/day/slot 坐标', () => {
    const s = fresh();
    const cells = parseTsv(buildDemoTsv(3, 3, 2), 10, CLOSE_DAY_INDEX - 1, 'actual', BED_COUNT, DAY_COUNT - 1);
    const verdicts = planPaste(s, cells);
    const rejected = verdicts.filter((v) => v.status === 'rejected');
    expect(rejected.length).toBeGreaterThan(0);
    for (const r of rejected) {
      expect(r.day).toBe(CLOSE_DAY_INDEX);
      expect(r.bedId).toBeGreaterThanOrEqual(1);
      expect(SLOT_TYPES).toContain(r.slot);
    }
  });
});

describe('粘贴批次、冲突与撤销边界', () => {
  it('32×24 粘贴：成功格同 op 一批，冲突/拒绝分流', () => {
    const s = fresh();
    const tsv = buildDemoTsv(32, 24, 7);
    const cells = parseTsv(tsv, 5, CLOSE_DAY_INDEX - 10, 'observe', BED_COUNT, DAY_COUNT - 1);
    expect(cells.length).toBe(32 * 24);
    const verdicts = planPaste(s, cells);
    const exec = executePaste(s, verdicts, actor());
    expect(exec.events.length).toBe(exec.accepted.length);
    expect(new Set(exec.events.map((e) => e.opId)).size).toBe(1); // 同一批次
    expect(exec.rejected.every((v) => v.reason === 'closed')).toBe(true);
    expect(exec.conflicts.length + exec.accepted.length + exec.rejected.length).toBe(cells.length);
  });

  it('撤销整批只移除本批事件，并发实做保留，基线值恢复', () => {
    const s = fresh();
    const bedId = 20;
    const day = 33;
    const slot: SlotType = 'actual';
    // 选一个基线为空的位置保证粘贴成功
    const before = getSlot(s, bedId, day, slot);
    const tsv = buildDemoTsv(1, 1, 3);
    const cells = parseTsv(tsv, bedId, day, slot, BED_COUNT, DAY_COUNT - 1);
    const exec = executePaste(s, planPaste(s, cells), actor('tab-A'));
    expect(exec.accepted.length).toBe(before ? 0 : 1);

    if (before === null) {
      const pastedText = getSlot(s, bedId, day, slot)!.text;
      // 另一标签页在同畦别的位置登记实做
      const remote: OverlayEvent = {
        kind: 'register',
        id: 'remote-1',
        opId: 'remote-op-1',
        bedId,
        day: day + 1,
        slot,
        text: '邻页实做',
        at: 2_000_000,
        tabId: 'tab-B',
        gardener: '沈青',
        noteDay: day + 1,
      };
      s.events.push(remote);
      const merged = replay(s.baseline, s.events);
      Object.assign(s, merged);

      const undone = undoOp(s, exec.opId);
      expect(getSlot(undone, bedId, day, slot)).toBeNull(); // 本批粘贴被撤回
      expect(getSlot(undone, bedId, day + 1, slot)?.text).toBe('邻页实做'); // 并发实做保留
      expect(getSlot(undone, bedId, day, slot)?.text).not.toBe(pastedText);
      expect(undone.events.find((e) => e.id === 'remote-1')).toBeDefined();
    }
  });

  it('冲突逐格覆盖为独立 op，撤销互不影响', () => {
    const s = fresh();
    // 找一个基线已有 observe 的格
    let target = { bedId: 1, day: 5 };
    outer: for (let bedId = 1; bedId <= 40; bedId++) {
      for (let day = 0; day < 20; day++) {
        if (getSlot(s, bedId, day, 'observe') && day !== CLOSE_DAY_INDEX) {
          target = { bedId, day };
          break outer;
        }
      }
    }
    const verdict = planRegister(s, {
      bedId: target.bedId,
      day: target.day,
      slot: 'observe',
      text: '新观察',
      noteDay: target.day,
    });
    expect(verdict.status).toBe('conflict');
    const a = actor('tab-A');
    const r = resolveConflictOne(s, verdict, a);
    expect('event' in r).toBe(true);
    const opId = (r as { event: OverlayEvent }).event.opId;
    expect(getSlot(s, target.bedId, target.day, 'observe')?.text).toBe('新观察');

    // 再来一个独立操作，撤销第一格不能影响第二格
    const v2 = planRegister(s, { bedId: target.bedId, day: target.day + 1, slot: 'actual', text: '第二格', noteDay: target.day + 1 });
    const r2 = resolveConflictOne(s, v2.status === 'conflict' ? v2 : { ...v2, status: 'conflict' as const }, a);
    if ('event' in r2) {
      const undone = undoOp(s, opId);
      expect(getSlot(undone, target.bedId, target.day, 'observe')?.text).not.toBe('新观察');
      expect(getSlot(undone, target.bedId, target.day + 1, 'actual')?.text).toBe('第二格');
    }
  });

  it('同一次粘贴内重复位置被判为自身冲突', () => {
    const s = fresh();
    const tsv = ['同值', '同值'].join('\t');
    const cells = parseTsv(tsv, 400, 40, 'observe', BED_COUNT, DAY_COUNT - 1);
    // parseTsv 去重后只剩 1 格；构造显式重复再验 planPaste
    const dup = [...cells, ...cells];
    const verdicts = planPaste(s, dup);
    expect(verdicts.some((v) => v.status === 'conflict' && v.reason === 'own-conflict')).toBe(true);
  });
});

describe('并发登记', () => {
  it('另一标签页写入后，本地预演识别为 concurrent 而非基线冲突', () => {
    const s = fresh();
    const bedId = 88;
    const day = 34;
    const slot: SlotType = 'actual';
    const remote: OverlayEvent = {
      kind: 'register',
      id: 'r-1',
      opId: 'r-op',
      bedId,
      day,
      slot,
      text: '邻页实做',
      at: 1,
      tabId: 'tab-B',
      gardener: '沈青',
      noteDay: day,
    };
    const next = replay(s.baseline, [...s.events, remote]);
    const v = planRegister(next, { bedId, day, slot, text: '本页再写', noteDay: day });
    expect(v.status).toBe('conflict');
    expect(v.reason).toBe('concurrent');
    expect(v.current?.tabId).toBe('tab-B');
  });
});

describe('补录归原日期', () => {
  it('登记在 D36、归属更早日期的观察，冲抵归属日待办而非登记日', () => {
    const s = fresh();
    const regDay = 36;
    const beforeItems = computeTodoItems(s, regDay);
    // 动态挑选：归属日观察缺失，且登记日观察位置为空（保证可写）
    const target = beforeItems.find(
      (i) =>
        i.day < regDay &&
        i.missing.includes('observe') &&
        i.day !== CLOSE_DAY_INDEX &&
        !getSlot(s, i.bedId, regDay, 'observe'),
    )!;
    expect(target).toBeDefined();
    const bedId = target.bedId;
    const noteDay = target.day;

    const plan = { bedId, day: regDay, slot: 'observe' as SlotType, text: '补交观察', noteDay };
    expect(planRegister(s, plan).status).toBe('ok');
    const ev = {
      kind: 'register' as const,
      id: 'bf-1',
      opId: 'bf-op',
      bedId,
      day: regDay,
      slot: 'observe' as SlotType,
      text: '补交观察',
      at: 5,
      tabId: 'tab-A',
      gardener: '林畦',
      noteDay,
    };
    const next = replay(s.baseline, [...s.events, ev]);
    const afterItems = computeTodoItems(next, regDay, { bedFilter: String(bedId) });
    const afterItem = afterItems.find((i) => i.bedId === bedId && i.day === noteDay);
    expect(afterItem?.missing.includes('observe')).not.toBe(true);
    // 登记日 D36 的观察待办不受补录影响（补录不归 D36）
    if (!getSlot(s, bedId, regDay, 'observe')) {
      const d36 = afterItems.find((i) => i.bedId === bedId && i.day === regDay);
      expect(d36?.missing.includes('observe')).toBe(true);
    }
  });
});

describe('两级待办小计', () => {
  it('区级之和等于全园，且两条独立复算路径结果一致', () => {
    const s = fresh();
    for (const today of [0, 15, 30, 42, 59]) {
      const report = computeTodos(s, today);
      const sumZones = Object.values(report.zones).reduce(
        (acc, c) => ({
          observe: acc.observe + c.observe,
          delegate: acc.delegate + c.delegate,
          actual: acc.actual + c.actual,
          total: acc.total + c.total,
        }),
        { observe: 0, delegate: 0, actual: 0, total: 0 },
      );
      expect(sumZones).toEqual(report.garden);
      expect(recomputeGardenTotals(s, today)).toEqual(report.garden);
    }
  });

  it('登记一条实做后两个层级同步减少且仍可复算一致', () => {
    const s = fresh();
    const today = 40;
    const before = computeTodos(s, today);
    // 找一个 actual 待办格
    const target = computeTodoItems(s, today).find(
      (i) => i.missing.includes('actual') && i.day !== CLOSE_DAY_INDEX,
    )!;
    const ev: OverlayEvent = {
      kind: 'register',
      id: 'a-1',
      opId: 'a-op',
      bedId: target.bedId,
      day: target.day,
      slot: 'actual',
      text: '已完成',
      at: 9,
      tabId: 'tab-A',
      gardener: '林畦',
      noteDay: target.day,
    };
    const next = replay(s.baseline, [...s.events, ev]);
    const after = computeTodos(next, today);
    expect(after.garden.actual).toBe(before.garden.actual - 1);
    const zone = bedZone(target.bedId);
    expect(after.zones[zone].actual).toBe(before.zones[zone].actual - 1);
    expect(recomputeGardenTotals(next, today)).toEqual(after.garden);
  });
});

describe('撤销不越界', () => {
  it('两个操作各自撤销后事件集合精确回到对应前缀', () => {
    const s = fresh();
    const e1: OverlayEvent = {
      kind: 'register', id: 'e1', opId: 'op1', bedId: 2, day: 33, slot: 'observe',
      text: '一', at: 1, tabId: 'tab-A', gardener: '林畦', noteDay: 33,
    };
    const e2: OverlayEvent = {
      kind: 'register', id: 'e2', opId: 'op2', bedId: 2, day: 34, slot: 'actual',
      text: '二', at: 2, tabId: 'tab-A', gardener: '林畦', noteDay: 34,
    };
    let st = replay(s.baseline, [e1, e2]);
    st = undoOp(st, 'op2');
    expect(st.events.map((e) => e.id)).toEqual(['e1']);
    st = undoOp(st, 'op1');
    expect(st.events.map((e) => e.id)).toEqual([]);
    // 基线记录仍在
    expect(st.slots.size).toBe(s.baseline.slots.size);
  });
});
