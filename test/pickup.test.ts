import { describe, expect, it } from 'vitest';
import {
  HARVEST_AREAS,
  CONFIRMED_AREA_UNITS,
  areaOfBed,
  bedCodeOf,
  buildSourceDoc,
  checkEligibility,
  fingerprintIssued,
  judgePickup,
  reconcileLate,
  unitsForArea,
  type LateRecord,
  type PickupUnitRecord,
  type ShiftBatchState,
  type ShiftSpan,
} from '../src/core/pickup';

const shift: ShiftSpan = {
  shiftId: 'shift-2026-10-12-0930',
  from: 1791797400000,
  to: 1791797400000 + 70 * 60_000,
  previousShiftId: 'shift-2026-10-12-0850',
};

const preparedBatch = (scope: 'list' | 'sources' = 'list'): ShiftBatchState => ({
  shiftId: shift.shiftId,
  scope,
  prepared: true,
  preparedAt: 1,
  sourcePresent: scope === 'sources',
});

describe('采收区来源与可发物', () => {
  it('两个已确认区恰好 15 件；未确认区不产生可发物', () => {
    const confirmed = HARVEST_AREAS.filter((a) => a.status === 'confirmed');
    expect(confirmed.length).toBe(2);
    for (const a of confirmed) {
      expect(a.unitCount).toBe(CONFIRMED_AREA_UNITS);
      const units = unitsForArea(a.id);
      expect(units.length).toBe(15);
      expect(new Set(units.map((u) => u.id)).size).toBe(15);
    }
    const unconfirmed = HARVEST_AREAS.find((a) => a.status !== 'confirmed')!;
    expect(unconfirmed.unitCount).toBeNull();
    expect(unitsForArea(unconfirmed.id)).toEqual([]);
  });

  it('两个区的可发物编号完全不重叠', () => {
    const a = unitsForArea('AREA-A').map((u) => u.id);
    const c = unitsForArea('AREA-C').map((u) => u.id);
    expect(a.filter((x) => c.includes(x))).toEqual([]);
  });

  it('未确认区没有来源图；已确认区来源图带版本与件数', () => {
    expect(buildSourceDoc('AREA-B')).toBeNull();
    const doc = buildSourceDoc('AREA-A')!;
    expect(doc.unitCount).toBe(15);
    expect(doc.rev).toBe('rev-2026-10-12-A');
    expect(doc.checksum).toContain('AREA-A-U015');
  });
});

describe('领取资格', () => {
  const own = (holder: string, returnedDay: number | null = null) => ({ holder, returnedDay });

  it('在畦成员且区一致 → eligible；交还 / 未知 / 跨区分别不可领', () => {
    expect(checkEligibility('林畦', 3, 'AREA-A', own('林畦')).state).toBe('eligible');
    expect(checkEligibility('吴秧', 13, 'AREA-A', own('吴秧', 13)).state).toBe('inactive');
    expect(checkEligibility('路人', 3, 'AREA-A', own('林畦')).state).toBe('unknown');
    expect(checkEligibility('林畦', 74, 'AREA-A', own('林畦')).state).toBe('wrong-area');
    expect(bedCodeOf(3)).toBe('Z1-03');
    expect(areaOfBed(74)).toBe('AREA-B');
  });
});

describe('发放判定', () => {
  const req = (unitId: string, areaId: string) => ({
    unitId,
    areaId,
    gardener: '林畦',
    bedId: 3,
  });
  const evidence = { bedCode: 'Z1-03', eligible: true, prepared: true };

  it('已准备 + 资格通过 + 未发 → ok；同件再发 → unit-taken', () => {
    const issued = new Map<string, PickupUnitRecord>();
    const first = judgePickup(req('AREA-A-U001', 'AREA-A'), preparedBatch(), issued, evidence);
    expect(first.status).toBe('ok');
    issued.set('AREA-A-U001', { unitId: 'AREA-A-U001', areaId: 'AREA-A', gardener: '林畦', bedCode: 'Z1-03', at: 1 });
    const second = judgePickup(req('AREA-A-U001', 'AREA-A'), preparedBatch(), issued, evidence);
    expect(second.status).toBe('rejected');
    expect(second.reason).toBe('unit-taken');
  });

  it('未准备 / 未确认区 / 资格未过 / 区号不匹配 都被拒绝', () => {
    const issued = new Map<string, PickupUnitRecord>();
    expect(judgePickup(req('AREA-A-U001', 'AREA-A'), { ...preparedBatch(), prepared: false }, issued, evidence).reason).toBe('not-prepared');
    expect(judgePickup(req('AREA-B-U001', 'AREA-B'), preparedBatch(), issued, evidence).reason).toBe('area-unconfirmed');
    expect(judgePickup(req('AREA-A-U001', 'AREA-A'), preparedBatch(), issued, { ...evidence, eligible: false }).reason).toBe('ineligible');
    expect(judgePickup(req('AREA-C-U001', 'AREA-A'), preparedBatch(), issued, evidence).reason).toBe('area-mismatch');
  });

  it('清单 + 来源图范围但来源图缺失 → 拒发', () => {
    const issued = new Map<string, PickupUnitRecord>();
    const batch: ShiftBatchState = { ...preparedBatch('sources'), sourcePresent: false };
    expect(judgePickup(req('AREA-A-U001', 'AREA-A'), batch, issued, evidence).reason).toBe('no-source');
  });
});

describe('上线迟到记录', () => {
  const late = (id: string, unitId: string, shiftId = shift.previousShiftId, recordedAt = shift.from - 60_000): LateRecord => ({
    id,
    areaId: 'AREA-A',
    unitId,
    gardener: '沈青',
    bedCode: 'Z1-06',
    previousShiftId: shiftId,
    recordedAt,
  });

  it('与本班同件去重；上一班归档；他班拒收；本班发件指纹不变', () => {
    const local = new Map<string, PickupUnitRecord>([
      ['AREA-A-U001', { unitId: 'AREA-A-U001', areaId: 'AREA-A', gardener: '林畦', bedCode: 'Z1-03', at: 1 }],
      ['AREA-C-U001', { unitId: 'AREA-C-U001', areaId: 'AREA-C', gardener: '陈种', bedCode: 'Z3-01', at: 2 }],
    ]);
    const incoming = [
      late('l1', 'AREA-C-U015'),
      late('l2', 'AREA-A-U012'),
      late('dup', 'AREA-A-U001'),
      late('foreign', 'AREA-A-U003', shift.shiftId, shift.to + 10_000),
      late('dup', 'AREA-A-U012'),
    ];
    const before = fingerprintIssued(local);
    const out = reconcileLate(incoming, local, shift);
    expect(out.archived.map((r) => r.id)).toEqual(['l1', 'l2']);
    expect(out.deduped.map((r) => r.id)).toEqual(['dup', 'dup']);
    expect(out.rejectedForeign.map((r) => r.id)).toEqual(['foreign']);
    expect(out.touchedLocalUnits).toEqual(['AREA-A-U001']);
    expect(fingerprintIssued(local)).toBe(before);
    // 本班本地集合完全未被 reconcile 改动
    expect(local.size).toBe(2);
  });

  it('已归档的迟到记录重复拉取不会再次入库', () => {
    const local = new Map<string, PickupUnitRecord>();
    const incoming = [late('l1', 'AREA-A-U012')];
    const first = reconcileLate(incoming, local, shift);
    expect(first.archived.length).toBe(1);
    const second = reconcileLate(incoming, local, shift, new Set(['l1']));
    expect(second.archived.length).toBe(0);
    expect(second.deduped.length).toBe(1);
  });
});
