import { useMemo, useState } from 'react';
import {
  SLOT_LABEL,
  ZONE_COUNT,
  bedCode,
  formatDay,
  type SlotType,
} from '../core/types';
import { computeTodoItems, computeTodos, recomputeGardenTotals } from '../core/engine';
import type { GardenStore } from '../state/GardenStore';
import { useEngineState } from '../state/useEngineState';
import type { LocateTarget } from '../components/VirtualGrid';

interface Props {
  store: GardenStore;
  today: number;
  onTodayChange: (day: number) => void;
  onLocate: (t: LocateTarget) => void;
}

export default function TodoView({ store, today, onTodayChange, onLocate }: Props) {
  const state = useEngineState(store);
  const [bedFilter, setBedFilter] = useState('');

  const report = useMemo(() => computeTodos(state, today), [state, today]);
  const check = useMemo(() => recomputeGardenTotals(state, today), [state, today]);
  const consistent =
    check.observe === report.garden.observe &&
    check.delegate === report.garden.delegate &&
    check.actual === report.garden.actual &&
    check.total === report.garden.total;

  const zoneSum = useMemo(() => {
    const s = { observe: 0, delegate: 0, actual: 0, total: 0 };
    for (let z = 1; z <= ZONE_COUNT; z++) {
      const c = report.zones[z];
      s.observe += c.observe;
      s.delegate += c.delegate;
      s.actual += c.actual;
      s.total += c.total;
    }
    return s;
  }, [report]);

  const filtered = useMemo(
    () => computeTodoItems(state, today, { bedFilter, limit: 200 }),
    [state, today, bedFilter],
  );

  return (
    <div className="panel">
      <div className="card">
        <h2>两级待办小计（区级 → 全园，截至 D{today + 1}）</h2>
        <div className="field" style={{ maxWidth: 260, marginBottom: 10 }}>
          <label>“今天”下标（回放季首→季末）</label>
          <input
            type="range"
            min={0}
            max={59}
            value={today}
            onChange={(e) => onTodayChange(Number(e.target.value))}
            data-testid="today-slider"
          />
        </div>
        <table className="todo" data-testid="todo-table">
          <thead>
            <tr>
              <th>层级</th>
              <th>观察待办</th>
              <th>代做待办</th>
              <th>实做待办</th>
              <th>合计</th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: ZONE_COUNT }, (_, i) => i + 1).map((z) => (
              <tr key={z} data-testid={`zone-row-${z}`}>
                <td>第 {z} 区（畦 {bedCode((z - 1) * 60 + 1)} ~ {bedCode(z * 60)}）</td>
                <td>{report.zones[z].observe}</td>
                <td>{report.zones[z].delegate}</td>
                <td>{report.zones[z].actual}</td>
                <td>{report.zones[z].total}</td>
              </tr>
            ))}
            <tr className="garden" data-testid="garden-row">
              <td>全园合计（区级之和）</td>
              <td>{zoneSum.observe}</td>
              <td>{zoneSum.delegate}</td>
              <td>{zoneSum.actual}</td>
              <td>{zoneSum.total}</td>
            </tr>
          </tbody>
        </table>
        <p className={consistent ? 'check-ok' : 'check-bad'} data-testid="recompute-check">
          {consistent
            ? `✓ 独立复算一致（${check.observe}/${check.delegate}/${check.actual}，合计 ${check.total}）——同一批有效记录两条路径结果相同`
            : '✗ 两条复算路径结果不一致'}
        </p>
      </div>

      <div className="card">
        <h2>待办明细（可定位到畦日，最多展示 200 条）</h2>
        <div className="field" style={{ maxWidth: 260, marginBottom: 10 }}>
          <label>按畦号过滤（如 Z3-12 或 132）</label>
          <input value={bedFilter} onChange={(e) => setBedFilter(e.target.value)} data-testid="todo-filter" />
        </div>
        <div className="loc-list" data-testid="todo-items">
          {filtered.length === 0 && <div className="empty-note">没有待办</div>}
          {filtered.map((it, i) => (
            <div className="loc-item" key={`${it.bedId}-${it.day}`}>
              <span className="where">
                <b>{bedCode(it.bedId)}</b> · {formatDay(it.day)} · 缺：
                {it.missing.map((m: SlotType) => SLOT_LABEL[m]).join('、')}
              </span>
              <button
                onClick={() => onLocate({ bedId: it.bedId, day: it.day, nonce: i })}
                data-testid={`todo-locate-${i}`}
              >
                定位
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
