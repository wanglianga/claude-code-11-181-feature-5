import { useMemo, useState } from 'react';
import {
  CONFIRMED_AREA_UNITS,
  HARVEST_AREAS,
  PICKUP_SCOPE_LABEL,
  areaOfBed,
  bedCodeOf,
  checkEligibility,
  confirmedAreas,
  unitsForArea,
  type HarvestArea,
  type PickupUnit,
} from '../core/pickup';
import type { GardenStore } from '../state/GardenStore';
import { useEngineState } from '../state/useEngineState';
import {
  PREVIOUS_SHIFT_LABEL,
  SHIFT_LABEL,
  usePickupSession,
  type PickupSession,
} from '../state/pickupSession';
import type { ShellState } from '../state/shell';

interface Props {
  store: GardenStore;
  session: PickupSession;
  shell: ShellState;
  online: boolean;
  onToast: (msg: string) => void;
}

export default function PickupView({ store, session, shell, online, onToast }: Props) {
  const snap = usePickupSession(session);
  const engine = useEngineState(store);
  const [gardener, setGardener] = useState('林畦');
  const [bedCode, setBedCode] = useState('Z1-03');
  const [selectedArea, setSelectedArea] = useState('AREA-A');
  const [selectedUnit, setSelectedUnit] = useState('AREA-A-U001');
  const [busy, setBusy] = useState(false);

  const candidates = useMemo(() => {
    // 从确定性基线取四个身份样本：两个已确认区的在畦成员、一个已交还、一个区外
    const picks: Array<[string, number]> = [
      ['林畦', 3],
      ['陈种', 121],
      ['吴秧', 13],
      ['赵圃', 74],
    ];
    return picks.map(([g, bed]) => ({ gardener: g, bedId: bed }));
  }, []);

  // 资格是「对本次领取的采收区」核对：畦所属区必须与领取区一致，且在畦未交还。
  const eligibility = useMemo(() => {
    const bedId = bedIdFromCode(bedCode);
    if (bedId == null) return null;
    return checkEligibility(gardener, bedId, selectedArea, engine.ownership.get(bedId));
  }, [gardener, bedCode, selectedArea, engine]);

  const units = unitsForArea(selectedUnitArea());
  const issuedIds = new Set(snap.records.map((r) => r.unitId));

  const run = async (fn: () => Promise<{ ok: boolean; message: string }>) => {
    setBusy(true);
    try {
      const r = await fn();
      if (!r.ok) onToast(r.message);
      else onToast(r.message);
    } finally {
      setBusy(false);
    }
  };

  if (snap.phase === 'loading') {
    return <div className="empty-note">正在从本地 IndexedDB 恢复本班领用清单…</div>;
  }

  return (
    <div className="panel pickup-panel" data-testid="pickup-view">
      <div className="card">
        <div className="pickup-head">
          <h2>
            当班领用 · {SHIFT_LABEL}
            <span className="hint">（值日员在信号死角：查资格与来源 → 登记发放）</span>
          </h2>
          <div className="pickup-flags">
            <span className={`pill ${shell.status === 'ready' ? 'pill-ok' : shell.status === 'failed' ? 'pill-bad' : 'pill-warn'}`} data-testid="shell-state">
              离线壳：
              {shell.status === 'ready'
                ? '可断网冷开'
                : shell.status === 'unsupported'
                  ? '浏览器不支持'
                  : shell.status === 'failed'
                    ? '未就绪'
                    : shell.status === 'disabled'
                      ? '开发模式未启用'
                      : '准备中'}
            </span>
            {shell.status === 'ready' && (
              <span className="pill" data-testid="shell-build">
                发布版 {shell.buildId || '—'}
              </span>
            )}
            <span className={`pill ${online ? 'pill-ok' : 'pill-warn'}`} data-testid="network-state">
              {online ? '在线' : '已断网'}
            </span>
            <span className={`pill ${snap.storageAvailable ? 'pill-ok' : 'pill-bad'}`} data-testid="storage-state">
              本地持久：{snap.storageAvailable ? 'IndexedDB 可用' : '不可用（拒绝准备）'}
            </span>
          </div>
        </div>
        <div className="pickup-metrics" data-testid="pickup-metrics">
          <div>
            <span>已恢复</span>
            <b data-testid="hydrate-ms">{snap.hydratedAt != null ? `${snap.hydratedAt} ms` : '—'}</b>
            <small>{snap.hydratedFrom === 'cold' ? '冷重开' : '本会话'}</small>
          </div>
          <div>
            <span>清单占用</span>
            <b data-testid="list-bytes">{fmtBytes(snap.listBytes)}</b>
            <small>kv store</small>
          </div>
          <div>
            <span>来源图占用</span>
            <b data-testid="source-bytes">{fmtBytes(snap.sourceBytes)}</b>
            <small>sources store</small>
          </div>
          <div>
            <span>本地合计</span>
            <b data-testid="total-bytes">{fmtBytes(snap.listBytes + snap.sourceBytes)}</b>
            <small>预算 ≤ 20 MiB</small>
          </div>
          <div>
            <span>已发</span>
            <b data-testid="issued-count">{snap.records.length}</b>
            <small>本班</small>
          </div>
        </div>
      </div>

      <AreaCards areas={HARVEST_AREAS} issued={issuedIds} />

      <div className="card" data-testid="prepare-card">
        <h2>断网前：准备清单（两种范围，占用不同）</h2>
        {snap.prepared ? (
          <p className="check-ok" data-testid="prepared-state">
            ✓ 本班已准备：{snap.scope ? PICKUP_SCOPE_LABEL[snap.scope] : ''} · 准备于 {new Date(snap.preparedAt!).toLocaleTimeString()} ·
            清单 {fmtBytes(snap.listBytes)} {snap.scope === 'sources' ? `+ 来源图 ${fmtBytes(snap.sourceBytes)}` : '（未落来源图）'}
          </p>
        ) : (
          <p className="hint" data-testid="prepared-state">
            尚未准备。仅清单只写 kv store；清单 + 来源图会在独立 sources store 额外落 {confirmedAreas().length} 张来源图，占用更大。
          </p>
        )}
        <div className="pickup-actions">
          <button
            className="primary"
            disabled={busy || !snap.storageAvailable}
            onClick={() => run(() => session.prepare('list'))}
            data-testid="prepare-list"
          >
            仅准备清单
          </button>
          <button
            className="primary"
            disabled={busy || !snap.storageAvailable}
            onClick={() => run(() => session.prepare('sources'))}
            data-testid="prepare-sources"
          >
            准备清单 + 来源图
          </button>
          <span className="hint">准备后立即断网也可办理；冷重开按本地恢复。</span>
        </div>
      </div>

      <div className="card">
        <h2>查本班资格 + 领用来源</h2>
        <div className="form-grid">
          <div className="field">
            <label>值日员抽查身份</label>
            <input value={gardener} onChange={(e) => setGardener(e.target.value)} data-testid="pickup-gardener" />
          </div>
          <div className="field">
            <label>所在畦号</label>
            <input value={bedCode} onChange={(e) => setBedCode(e.target.value)} data-testid="pickup-bed" />
          </div>
          <div className="field">
            <label>领取来源（采收区）</label>
            <select
              value={selectedArea}
              onChange={(e) => {
                setSelectedArea(e.target.value);
                setSelectedUnit(unitsForArea(e.target.value)[0]?.id ?? '');
              }}
              data-testid="pickup-area"
            >
              {HARVEST_AREAS.map((a) => (
                <option key={a.id} value={a.id} disabled={a.status !== 'confirmed'}>
                  {a.name}（{a.status === 'confirmed' ? `${a.unitCount} 件` : '资料未确认'}）
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>可发物</label>
            <select value={selectedUnit} onChange={(e) => setSelectedUnit(e.target.value)} data-testid="pickup-unit">
              {units.map((u) => (
                <option key={u.id} value={u.id} disabled={issuedIds.has(u.id)}>
                  {u.label} · {u.id} {issuedIds.has(u.id) ? '（已发）' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
        {eligibility && (
          <div className={`verdict ${eligibility.state === 'eligible' ? 'ok' : 'rejected'}`} data-testid="eligibility-verdict">
            <span data-testid="eligibility-state">{eligibility.state}</span> · {eligibility.reason}
          </div>
        )}
        <div className="pickup-actions">
          <button
            className="primary"
            disabled={busy || !snap.prepared || eligibility?.state !== 'eligible'}
            onClick={() =>
              run(() =>
                session.issue(
                  {
                    unitId: selectedUnit,
                    areaId: selectedUnitArea(),
                    gardener,
                    bedId: bedIdFromCode(bedCode) ?? 0,
                  },
                  bedCode,
                  eligibility?.state === 'eligible',
                ),
              )
            }
            data-testid="issue-unit"
          >
            登记发放（离线可用）
          </button>
          <span className="hint">须先核对：资格通过 + 本班已准备 + 该件未发。</span>
        </div>
        <div className="roster" data-testid="roster">
          <span className="hint">取样：</span>
          {candidates.map((c) => {
            const own = engine.ownership.get(c.bedId);
            const check = checkEligibility(c.gardener, c.bedId, areaOfBed(c.bedId), own);
            return (
              <button
                key={`${c.gardener}-${c.bedId}`}
                className={`roster-chip ${check.state}`}
                title={check.reason}
                onClick={() => {
                  const a = areaOfBed(c.bedId);
                  setGardener(c.gardener);
                  setBedCode(bedCodeOf(c.bedId));
                  // 未确认区不能作为领取来源；保留原领取区，让资格显示为跨区/不可领
                  const target = unitsForArea(a).length > 0 ? a : selectedArea;
                  setSelectedArea(target);
                  setSelectedUnit(unitsForArea(target)[0]?.id ?? '');
                }}
              >
                {c.gardener} · {bedCodeOf(c.bedId)} · {check.state}
              </button>
            );
          })}
        </div>
      </div>

      <IssueList units={unitsForArea(selectedUnitArea())} records={snap.records} />

      <div className="card">
        <h2>上线后：接收上一班迟到记录</h2>
        <p className="hint">
          上一班 {PREVIOUS_SHIFT_LABEL} 的记录在断网时未能同步；恢复网络后拉取。归档只写迟到清单，本班发件集合不可被改动；
          与本班同件的迟到记录去重，确认不重复发放。
        </p>
        <div className="pickup-actions">
          <button
            className="primary"
            disabled={busy || !snap.prepared || !online}
            onClick={() => run(() => session.syncLate())}
            data-testid="sync-late"
          >
            拉取上一班迟到记录
          </button>
          {!online && <span className="hint">当前断网：迟到记录需上线后拉取。</span>}
        </div>
        {snap.lastSync && (
          <div data-testid="sync-result">
            <div className="sync-result">
              归档 {snap.lastSync.archived.length} 条 · 去重 {snap.lastSync.deduped.length} 条 · 拒收{' '}
              {snap.lastSync.rejectedForeign.length} 条
              <div className={snap.immutable?.unchanged ? 'check-ok' : 'check-bad'} data-testid="immutable-check">
                本班发件指纹 {snap.immutable?.unchanged ? '未变（迟到数据不改本班）' : '被改动（异常）'}
              </div>
              {snap.lastSync.deduped.length > 0 && (
                <div className="hint">去重件：{snap.lastSync.deduped.map((r) => r.unitId).join('、')}</div>
              )}
            </div>
          </div>
        )}
        <div className="late-archive" data-testid="late-archive">
          <h2 style={{ marginTop: 12 }}>上一班迟到归档（落本地，冷重开仍在）</h2>
          <table className="todo compact" data-testid="late-table">
            <thead>
              <tr>
                <th>迟到件</th>
                <th>来源</th>
                <th>人员</th>
                <th>归属班次</th>
              </tr>
            </thead>
            <tbody>
              {snap.late.map((r) => (
                <tr key={r.id} data-testid={`late-${r.id}`}>
                  <td>{r.unitId}</td>
                  <td>{r.areaId}</td>
                  <td>
                    {r.gardener} · {r.bedCode}
                  </td>
                  <td>{r.previousShiftId}</td>
                </tr>
              ))}
              {snap.late.length === 0 && (
                <tr>
                  <td colSpan={4}>暂无归档</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {snap.syncError && (
          <p className="check-bad" data-testid="sync-error">
            {snap.syncError}
          </p>
        )}
      </div>

      {snap.lastAction && (
        <div className="pickup-log" data-testid="pickup-last-action">
          最近操作：{snap.lastAction}
        </div>
      )}
    </div>
  );

  function selectedUnitArea(): string {
    return selectedUnit.match(/^AREA-[A-Z]+/)?.[0] ?? selectedArea;
  }
}

function AreaCards({ areas, issued }: { areas: HarvestArea[]; issued: ReadonlySet<string> }) {
  return (
    <div className="area-grid" data-testid="area-cards">
      {areas.map((a) => {
        const unconfirmed = a.status !== 'confirmed';
        const units = unitsForArea(a.id);
        const issuedN = units.filter((u) => issued.has(u.id)).length;
        return (
          <div
            key={a.id}
            className={`area-card ${unconfirmed ? 'unconfirmed' : 'confirmed'}`}
            data-testid={`area-${a.id}`}
          >
            <div className="area-title">
              {a.name} <small>{a.id}</small>
            </div>
            {unconfirmed ? (
              <>
                <div className="area-count unconfirmed" data-testid={`area-${a.id}-status`}>
                  资料未确认
                </div>
                <div className="hint">来源未核：不按库存为零处理，也不可领取。</div>
                <div className="badge closed">不可发 / 未确认</div>
              </>
            ) : (
              <>
                <div className="area-count" data-testid={`area-${a.id}-count`}>
                  {a.unitCount} / {CONFIRMED_AREA_UNITS} 件
                </div>
                <div className="hint">
                  来源图 {a.sourceRev} · 已发 {issuedN} · 余 {units.length - issuedN}
                </div>
                <div className="badge concurrent">资料已确认</div>
              </>
            )}
            {unconfirmed && (
              <div className="hint" data-testid={`area-${a.id}-status-note`}>
                资料未确认：件数未知，既非零库存，也不可领
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function IssueList({ units, records }: { units: PickupUnit[]; records: Array<{ unitId: string; gardener: string; bedCode: string; at: number }> }) {
  const byUnits = new Map(units.map((u) => [u.id, u]));
  const rows = records.filter((r) => byUnits.has(r.unitId));
  return (
    <div className="card">
      <h2>本班发放记录（离线也即时落库）</h2>
      <table className="todo compact" data-testid="issued-table">
        <thead>
          <tr>
            <th>件</th>
            <th>领取人</th>
            <th>畦</th>
            <th>时间</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={4} className="empty-note">
                本区尚未发放
              </td>
            </tr>
          )}
          {rows.map((r) => (
            <tr key={r.unitId} data-testid={`issued-${r.unitId}`}>
              <td>
                {byUnits.get(r.unitId)!.label} · {r.unitId}
              </td>
              <td>{r.gardener}</td>
              <td>{r.bedCode}</td>
              <td>{new Date(r.at).toLocaleTimeString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function bedIdFromCode(code: string): number | null {
  const m = code.trim().match(/Z?(\d+)-(\d+)/i);
  if (!m) {
    const n = Number(code);
    return Number.isFinite(n) && n >= 1 && n <= 480 ? n : null;
  }
  return (Number(m[1]) - 1) * 60 + Number(m[2]);
}

function fmtBytes(n: number): string {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}
