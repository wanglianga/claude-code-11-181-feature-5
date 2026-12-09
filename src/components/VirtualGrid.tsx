import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BED_COUNT,
  BEDS_PER_ZONE,
  CLOSE_DAY_INDEX,
  DAY_COUNT,
  SLOT_LABEL,
  SLOT_TYPES,
  bedCode,
  formatDay,
  isClosedDay,
  slotKey,
  type PasteCellVerdict,
  type SlotType,
} from '../core/types';
import { parseTsv } from '../core/clipboard';
import { buildRegisterEvent, getSlot, planPaste, planRegister, type EngineState } from '../core/engine';
import type { GardenStore } from '../state/GardenStore';
import GridCell, { slotPrimitives } from './GridCell';

export const ROW_H = 52;
export const COL_W = 124;
export const LABEL_W = 96;
export const HEADER_H = 58;
const OVERSCAN = 4;

export interface LocateTarget {
  bedId: number;
  day: number;
  slot?: SlotType;
  nonce: number;
}

interface Selection {
  bedId: number;
  day: number;
  slot: SlotType;
}

interface Props {
  store: GardenStore;
  state: EngineState;
  gardener: string;
  locate: LocateTarget | null;
  onVerdicts: (verdicts: PasteCellVerdict[], source: 'paste' | 'register') => void;
  onToast: (msg: string) => void;
}

interface Metric {
  t0: number;
  raf: number;
}

declare global {
  interface Window {
    __gardenMetrics?: { keyLatencies: number[]; mark: (m: Metric) => void };
  }
}

export default function VirtualGrid({ store, state, gardener, locate, onVerdicts, onToast }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [sel, setSel] = useState<Selection>({ bedId: 1, day: 0, slot: 'observe' });
  const [editing, setEditing] = useState<{ sel: Selection; value: string } | null>(null);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const rafPending = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // 键盘反馈度量：keydown 时刻到两帧后（DOM 已反映新选择）
  useEffect(() => {
    window.__gardenMetrics = {
      keyLatencies: [],
      mark: (m: Metric) => {
        const finish = () => {
          window.__gardenMetrics!.keyLatencies.push(performance.now() - m.t0);
          if (window.__gardenMetrics!.keyLatencies.length > 500) {
            window.__gardenMetrics!.keyLatencies.shift();
          }
        };
        requestAnimationFrame(() => requestAnimationFrame(finish));
        void m.raf;
      },
    };
  }, []);

  const onScroll = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    if (rafPending.current != null) return;
    rafPending.current = requestAnimationFrame(() => {
      rafPending.current = null;
      setScroll({ top: el.scrollTop, left: el.scrollLeft });
    });
  }, []);

  const view = wrapRef.current;
  const vh = view?.clientHeight ?? 768;
  const vw = view?.clientWidth ?? 1024;

  const firstRow = Math.max(0, Math.floor(scroll.top / ROW_H) - OVERSCAN);
  const lastRow = Math.min(BED_COUNT - 1, Math.ceil((scroll.top + vh) / ROW_H) + OVERSCAN);
  const firstCol = Math.max(0, Math.floor(scroll.left / COL_W) - OVERSCAN);
  const lastCol = Math.min(DAY_COUNT - 1, Math.ceil((scroll.left + vw) / COL_W) + OVERSCAN);

  const rows = useMemo(() => {
    const out: number[] = [];
    for (let r = firstRow; r <= lastRow; r++) out.push(r);
    return out;
  }, [firstRow, lastRow]);
  const cols = useMemo(() => {
    const out: number[] = [];
    for (let c = firstCol; c <= lastCol; c++) out.push(c);
    return out;
  }, [firstCol, lastCol]);

  // 定位：滚动到目标格并闪烁
  useEffect(() => {
    if (!locate || !wrapRef.current) return;
    const el = wrapRef.current;
    const rowIdx = locate.bedId - 1;
    el.scrollTo({
      left: Math.max(0, LABEL_W + locate.day * COL_W - 40),
      top: Math.max(0, rowIdx * ROW_H - HEADER_H - 10),
      behavior: 'auto',
    });
    setSel({ bedId: locate.bedId, day: locate.day, slot: locate.slot ?? 'observe' });
    setFlashKey(slotKey(locate.bedId, locate.day, locate.slot ?? 'observe'));
    const t = setTimeout(() => setFlashKey(null), 1500);
    return () => clearTimeout(t);
  }, [locate]);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const move = useCallback((next: Selection) => {
    setSel({
      bedId: Math.min(BED_COUNT, Math.max(1, next.bedId)),
      day: Math.min(DAY_COUNT - 1, Math.max(0, next.day)),
      slot: next.slot,
    });
    setEditing(null);
  }, []);

  // 稳定回调：所有 memo 单元格共享，点击槽位即选中
  const onSelect = useCallback((bedId: number, day: number, slot: SlotType) => {
    setSel({ bedId, day, slot });
    setEditing(null);
  }, []);

  const commitEdit = useCallback(
    (target: Selection, text: string) => {
      const trimmed = text.trim();
      setEditing(null);
      if (!trimmed) return;
      const plan = {
        bedId: target.bedId,
        day: target.day,
        slot: target.slot,
        text: trimmed,
        noteDay: target.day,
      };
      const verdict = planRegister(store.getState(), plan);
      if (verdict.status === 'ok') {
        const e = buildRegisterEvent(store.getState(), plan, store.actor(gardener));
        store.applyLocal([e]);
        onToast(`已登记 ${bedCode(target.bedId)} · ${formatDay(target.day)} · ${SLOT_LABEL[target.slot]}`);
      } else {
        // 冲突/拒绝走统一对话框：拒绝格可定位，冲突格可逐格覆盖
        onVerdicts([verdict as PasteCellVerdict], 'register');
      }
    },
    [store, gardener, onToast, onVerdicts],
  );

  const onKeyDown = useCallback(
    (ev: React.KeyboardEvent) => {
      const t0 = performance.now();
      if (editing) return; // 编辑中由 input 自行处理
      const s = sel;
      let handled = true;
      switch (ev.key) {
        case 'ArrowDown':
          move({ ...s, bedId: s.bedId + 1 });
          break;
        case 'ArrowUp':
          move({ ...s, bedId: s.bedId - 1 });
          break;
        case 'ArrowRight':
          move({ ...s, day: s.day + 1 });
          break;
        case 'ArrowLeft':
          move({ ...s, day: s.day - 1 });
          break;
        case 'Tab':
          move({ ...s, slot: SLOT_TYPES[(SLOT_TYPES.indexOf(s.slot) + (ev.shiftKey ? 2 : 1)) % 3] });
          break;
        case 'Enter':
        case 'F2':
          setEditing({ sel: s, value: getSlot(store.getState(), s.bedId, s.day, s.slot)?.text ?? '' });
          break;
        case 'Backspace':
        case 'Delete': {
          // 仅允许清空本标签页自己的未关账叠加记录
          const cur = getSlot(store.getState(), s.bedId, s.day, s.slot);
          if (cur && cur.source === 'overlay' && cur.opId && cur.tabId === store.tabId && !isClosedDay(s.day)) {
            const next = store.getState().events.filter((e) => e.opId !== cur.opId);
            store.undoLocal(next);
            onToast('已撤销该格所属操作');
          } else if (isClosedDay(s.day)) {
            onToast('关账列不可修改');
          }
          break;
        }
        default:
          if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
            if (isClosedDay(s.day)) {
              onToast('关账列拒绝写入');
            } else {
              setEditing({ sel: s, value: ev.key });
            }
          } else {
            handled = false;
          }
      }
      if (handled) {
        ev.preventDefault();
        window.__gardenMetrics?.mark({ t0, raf: 0 });
      }
    },
    [editing, sel, move, store, onToast],
  );

  const onPaste = useCallback(
    (ev: React.ClipboardEvent) => {
      if (editing) return;
      ev.preventDefault();
      const tsv = ev.clipboardData.getData('text/plain');
      if (!tsv) return;
      const cells = parseTsv(tsv, sel.bedId, sel.day, sel.slot, BED_COUNT, DAY_COUNT - 1);
      if (cells.length === 0) {
        onToast('粘贴内容为空');
        return;
      }
      // 先预演，冲突/拒绝交由统一对话框处理
      const verdicts = planPaste(store.getState(), cells);
      onVerdicts(verdicts, 'paste');
    },
    [editing, sel, store, onToast, onVerdicts],
  );

  const totalW = LABEL_W + DAY_COUNT * COL_W;
  const totalH = HEADER_H + BED_COUNT * ROW_H;
  const selClosed = isClosedDay(sel.day);

  return (
    <div
      ref={wrapRef}
      className="grid-wrap"
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      onScroll={onScroll}
      data-testid="grid-wrap"
    >
      <div className="grid-canvas" style={{ width: totalW, height: totalH }}>
        {/* 表头：吸顶 + 畦号角标吸左 */}
        <div className="grid-header" style={{ width: totalW }}>
          <div className="corner">畦号 \ 日期</div>
          <div style={{ position: 'absolute', left: LABEL_W, top: 0, display: 'flex', height: HEADER_H }}>
            {cols.map((day) => (
              <div
                key={day}
                className={`day-head ${isClosedDay(day) ? 'closed' : ''} ${day === 42 ? 'today' : ''}`}
                style={{ width: COL_W }}
              >
                <div className="d1">
                  <span>D{day + 1}</span>
                  {isClosedDay(day) && <span title="关账列">🔒</span>}
                </div>
                <div className="d2">{formatDay(day)}</div>
              </div>
            ))}
          </div>
        </div>

        {/* 主体：仅渲染可视窗口内的行/列 */}
        <div className="grid-body" style={{ width: totalW, height: totalH - HEADER_H }}>
          {rows.map((r) => {
            const bedId = r + 1;
            const owner = state.ownership.get(bedId);
            return (
              <div
                key={bedId}
                className="row-line"
                style={{ position: 'absolute', left: 0, top: r * ROW_H, width: totalW, height: ROW_H }}
              >
                <div
                  className={`row-label ${owner?.returnedDay != null ? 'returned' : ''}`}
                  style={{ position: 'sticky', left: 0, top: 'auto', height: ROW_H, width: LABEL_W }}
                >
                  <span className="bed">{bedCode(bedId)}</span>
                  <span className="holder" title={owner ? `${owner.holder}${owner.returnedDay != null ? '（已交还）' : ''}` : '待认领'}>
                    {owner ? `${owner.holder}${owner.returnedDay != null ? '·还' : ''}` : '待认领'}
                  </span>
                </div>
                <div
                  style={{
                    position: 'absolute',
                    left: LABEL_W + firstCol * COL_W,
                    top: 0,
                    display: 'flex',
                    height: ROW_H,
                  }}
                >
                  {cols.map((day) => {
                    const closed = isClosedDay(day);
                    const cellFlash =
                      flashKey != null && SLOT_TYPES.some((s) => flashKey === slotKey(bedId, day, s));
                    const isSelectedCell = sel.bedId === bedId && sel.day === day;
                    const obs = slotPrimitives(getSlot(state, bedId, day, 'observe'), store.tabId, day);
                    const del = slotPrimitives(getSlot(state, bedId, day, 'delegate'), store.tabId, day);
                    const act = slotPrimitives(getSlot(state, bedId, day, 'actual'), store.tabId, day);
                    return (
                      <GridCell
                        key={day}
                        bedId={bedId}
                        day={day}
                        closed={closed}
                        todayCol={day === 42}
                        flash={cellFlash}
                        selectedSlot={isSelectedCell ? sel.slot : null}
                        observeText={obs.text}
                        observeRemote={obs.remote}
                        observeBackfill={obs.backfill}
                        delegateText={del.text}
                        delegateRemote={del.remote}
                        delegateBackfill={del.backfill}
                        actualText={act.text}
                        actualRemote={act.remote}
                        actualBackfill={act.backfill}
                        onSelect={onSelect}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}

          {/* 内联编辑器 */}
          {editing && (
            <div
              className="cell-editor"
              style={{
                left: LABEL_W + editing.sel.day * COL_W + 3,
                top: HEADER_H + (editing.sel.bedId - 1) * ROW_H + 2 + SLOT_TYPES.indexOf(editing.sel.slot) * 16,
              }}
            >
              <input
                ref={inputRef}
                value={editing.value}
                onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitEdit(editing.sel, editing.value);
                  if (e.key === 'Escape') setEditing(null);
                }}
                onBlur={() => commitEdit(editing.sel, editing.value)}
              />
            </div>
          )}
        </div>
      </div>
      <div style={{ position: 'fixed', right: 14, bottom: 10, color: 'var(--muted)', fontSize: 11, pointerEvents: 'none' }}>
        当前：{bedCode(sel.bedId)} · {formatDay(sel.day)} · {SLOT_LABEL[sel.slot]}
        {selClosed ? ' · 关账列（只读）' : ''} · 方向键移动 / Tab 换槽 / 回车编辑 / Ctrl+V 粘贴
      </div>
    </div>
  );
}

export { BEDS_PER_ZONE, CLOSE_DAY_INDEX };
