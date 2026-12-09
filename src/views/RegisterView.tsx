import { useState } from 'react';
import {
  BED_COUNT,
  CLOSE_DAY_INDEX,
  DAY_COUNT,
  SLOT_LABEL,
  SLOT_TYPES,
  bedCode,
  formatDayFull,
  isClosedDay,
  type PasteCellVerdict,
  type SlotType,
} from '../core/types';
import { buildRegisterEvent, planRegister } from '../core/engine';
import type { GardenStore } from '../state/GardenStore';
import { useEngineState } from '../state/useEngineState';
import { GARDENERS } from '../core/baseline';

interface Props {
  store: GardenStore;
  gardener: string;
  setGardener: (g: string) => void;
  onVerdicts: (verdicts: PasteCellVerdict[], source: 'register' | 'paste') => void;
  onToast: (msg: string) => void;
}

export default function RegisterView({ store, gardener, setGardener, onVerdicts, onToast }: Props) {
  const state = useEngineState(store);
  const [bedId, setBedId] = useState(1);
  const [day, setDay] = useState(35);
  const [slot, setSlot] = useState<SlotType>('actual');
  const [text, setText] = useState('');
  const [backfill, setBackfill] = useState(false);
  const [noteDay, setNoteDay] = useState(34);
  const [claimBed, setClaimBed] = useState(1);
  const [claimDay, setClaimDay] = useState(0);

  const submitRegister = () => {
    const t = text.trim();
    if (!t) {
      onToast('请填写登记内容');
      return;
    }
    const effectiveNote = backfill ? noteDay : day;
    const plan = { bedId, day, slot, text: t, noteDay: effectiveNote };
    const verdict = planRegister(store.getState(), plan);
    if (verdict.status === 'ok') {
      const e = buildRegisterEvent(store.getState(), plan, store.actor(gardener));
      store.applyLocal([e]);
      onToast(
        `已登记 ${bedCode(bedId)} · ${formatDayFull(day)} · ${SLOT_LABEL[slot]}${
          backfill ? `（补录归 ${formatDayFull(noteDay)}）` : ''
        }`,
      );
      setText('');
    } else {
      onVerdicts([verdict as PasteCellVerdict], 'register');
    }
  };

  const submitClaim = (kind: 'claim' | 'return') => {
    if (isClosedDay(claimDay)) {
      onToast('关账日不办理领畦/交还');
      return;
    }
    const e = {
      kind,
      id: store.actor(gardener).newId(),
      opId: store.actor(gardener).newId(),
      bedId: claimBed,
      day: claimDay,
      at: Date.now(),
      tabId: store.tabId,
      gardener,
    } as const;
    store.applyLocal([e]);
    onToast(`${kind === 'claim' ? '领畦' : '交还'} ${bedCode(claimBed)} 已记录`);
  };

  const owner = state.ownership.get(bedId);

  return (
    <div className="panel">
      <div className="card">
        <h2>园友身份（测试账号）</h2>
        <div className="form-grid">
          <div className="field">
            <label>当前园友</label>
            <select value={gardener} onChange={(e) => setGardener(e.target.value)} data-testid="gardener-select">
              {GARDENERS.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>本标签页 ID</label>
            <input value={store.tabId} readOnly data-testid="tab-id" />
          </div>
        </div>
      </div>

      <div className="card">
        <h2>登记：观察 / 代做 / 实做（补录可归原日期）</h2>
        <div className="form-grid">
          <div className="field">
            <label>畦号（1–{BED_COUNT}）</label>
            <input
              type="number"
              min={1}
              max={BED_COUNT}
              value={bedId}
              onChange={(e) => setBedId(Number(e.target.value))}
              data-testid="reg-bed"
            />
          </div>
          <div className="field">
            <label>登记到哪一天（0–{DAY_COUNT - 1}，{CLOSE_DAY_INDEX} 为关账列）</label>
            <input
              type="number"
              min={0}
              max={DAY_COUNT - 1}
              value={day}
              onChange={(e) => setDay(Number(e.target.value))}
              data-testid="reg-day"
            />
          </div>
          <div className="field">
            <label>位置类别</label>
            <select value={slot} onChange={(e) => setSlot(e.target.value as SlotType)} data-testid="reg-slot">
              {SLOT_TYPES.map((s) => (
                <option key={s} value={s}>
                  {SLOT_LABEL[s]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>内容</label>
            <input value={text} onChange={(e) => setText(e.target.value)} data-testid="reg-text" placeholder="如：已浇水20L" />
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={backfill} onChange={(e) => setBackfill(e.target.checked)} /> 补录（归原日期）
            </label>
            {backfill && (
              <input
                type="number"
                min={0}
                max={DAY_COUNT - 1}
                value={noteDay}
                onChange={(e) => setNoteDay(Number(e.target.value))}
                data-testid="reg-note-day"
              />
            )}
          </div>
        </div>
        <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
          <button className="primary" onClick={submitRegister} data-testid="reg-submit">
            提交登记
          </button>
          <span className="hint">
            {owner
              ? `该畦当前：${owner.holder}${owner.returnedDay != null ? '（已于 D' + (owner.returnedDay + 1) + ' 交还）' : ' 在畦'}`
              : '该畦待认领'}
            {isClosedDay(day) && <b style={{ color: 'var(--danger)' }}> · 关账列将拒绝写入</b>}
          </span>
        </div>
      </div>

      <div className="card">
        <h2>领畦 / 交还</h2>
        <div className="form-grid">
          <div className="field">
            <label>畦号</label>
            <input
              type="number"
              min={1}
              max={BED_COUNT}
              value={claimBed}
              onChange={(e) => setClaimBed(Number(e.target.value))}
              data-testid="claim-bed"
            />
          </div>
          <div className="field">
            <label>办理日期下标</label>
            <input
              type="number"
              min={0}
              max={DAY_COUNT - 1}
              value={claimDay}
              onChange={(e) => setClaimDay(Number(e.target.value))}
              data-testid="claim-day"
            />
          </div>
        </div>
        <div style={{ marginTop: 10, display: 'flex', gap: 10 }}>
          <button className="primary" onClick={() => submitClaim('claim')} data-testid="claim-submit">
            领畦
          </button>
          <button className="danger" onClick={() => submitClaim('return')} data-testid="return-submit">
            交还
          </button>
        </div>
      </div>
    </div>
  );
}
