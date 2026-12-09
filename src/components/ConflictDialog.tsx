import { CLOSE_DAY_INDEX, SLOT_LABEL, bedCode, formatDayFull, type PasteCellVerdict } from '../core/types';

interface Props {
  verdicts: PasteCellVerdict[];
  acceptedCount: number;
  onOverrideOne: (v: PasteCellVerdict) => void;
  onOverrideAll: () => void;
  onLocate: (v: PasteCellVerdict) => void;
  onClose: () => void;
}

const REASON_TEXT: Record<string, string> = {
  closed: '关账列：写入被拒绝',
  concurrent: '并发冲突：另一标签页已登记',
  'own-conflict': '位置已有记录',
};

/**
 * 粘贴/登记冲突对话框：
 * - 被拒绝的格（关账）只能定位，不能写入；
 * - 冲突格可逐格覆盖，也可一键全部覆盖（每格独立操作，撤销互不影响）；
 * - 已成功的格此前已作为同一个批次提交，可在「操作与撤销」中整批撤销。
 */
export default function ConflictDialog({
  verdicts,
  acceptedCount,
  onOverrideOne,
  onOverrideAll,
  onLocate,
  onClose,
}: Props) {
  const rejected = verdicts.filter((v) => v.status === 'rejected');
  const conflicts = verdicts.filter((v) => v.status === 'conflict');
  // 窗口化：最多渲染前 100 行，避免数百上千格同时进 DOM（全部覆盖仍作用于完整数组）
  const WINDOW = 100;
  const rejectedView = rejected.slice(0, WINDOW);
  const conflictsView = conflicts.slice(0, WINDOW);

  return (
    <div className="modal-mask" role="dialog" aria-modal="true" data-testid="conflict-dialog">
      <div className="modal">
        <h2>粘贴预检结果</h2>
        <div className="summary">
          成功 <b data-testid="accepted-count">{acceptedCount}</b> 格（已作为一批提交）· 冲突 {conflicts.length} 格 ·
          拒绝 {rejected.length} 格。撤销整批成功格请到「操作与撤销」。
        </div>

        {rejected.length > 0 && (
          <>
            <h2>被拒绝的格（关账列，只读）</h2>
            {rejectedView.map((v, i) => (
              <div className="conflict-row rejected" key={`r${i}`} data-testid={`rejected-row-${i}`}>
                <div className="meta">
                  <b>
                    {bedCode(v.bedId)} · {formatDayFull(v.day)} · {SLOT_LABEL[v.slot]}
                  </b>
                  <div className="cur">
                    {REASON_TEXT[v.reason ?? 'closed']}；待写入：「{v.text}」
                  </div>
                </div>
                <span className="badge closed">已拒绝</span>
                <button onClick={() => onLocate(v)} data-testid={`locate-rejected-${i}`}>
                  定位
                </button>
              </div>
            ))}
            {rejected.length > WINDOW && (
              <div className="summary">… 其余 {rejected.length - WINDOW} 个拒绝格同属关账列，坐标可在工作表中按 D{CLOSE_DAY_INDEX + 1} 列定位</div>
            )}
          </>
        )}

        {conflicts.length > 0 && (
          <>
            <h2>冲突格（可逐格处理）</h2>
            {conflictsView.map((v, i) => (
              <div className="conflict-row" key={`c${i}`} data-testid={`conflict-row-${i}`}>
                <div className="meta">
                  <b>
                    {bedCode(v.bedId)} · {formatDayFull(v.day)} · {SLOT_LABEL[v.slot]}
                  </b>
                  <div className="cur">
                    现有：「{v.current?.text ?? ''}」
                    {v.current?.source === 'overlay' ? `（来源 ${v.current.tabId}）` : '（基线记录）'} → 待写入：「
                    {v.text}」
                  </div>
                </div>
                <span className={`badge ${v.reason}`}>{REASON_TEXT[v.reason ?? 'own-conflict']}</span>
                <button className="primary" onClick={() => onOverrideOne(v)} data-testid={`override-one-${i}`}>
                  覆盖此格
                </button>
              </div>
            ))}
            {conflicts.length > WINDOW && (
              <div className="summary">仅展示前 {WINDOW} 行，共 {conflicts.length} 个冲突格；「全部覆盖」对完整清单生效</div>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button className="primary" onClick={onOverrideAll} data-testid="override-all">
                全部覆盖（{conflicts.length} 格，逐格独立可撤销）
              </button>
            </div>
          </>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
          <button className="primary" onClick={onClose} data-testid="dialog-close">
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
