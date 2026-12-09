import { listOps } from '../core/engine';
import type { GardenStore } from '../state/GardenStore';
import { useEngineState } from '../state/useEngineState';

interface Props {
  store: GardenStore;
  onToast: (msg: string) => void;
}

const KIND_LABEL: Record<string, string> = {
  paste: '粘贴批次',
  register: '登记',
  claim: '领畦',
  return: '交还',
};

export default function OpsView({ store, onToast }: Props) {
  const state = useEngineState(store);
  const ops = listOps(state);
  const opsView = ops.slice(0, 100);

  const undo = (opId: string, label: string) => {
    store.undoById(opId);
    onToast(`已撤销「${label}」：仅移除该操作的事件，并发实做与关账状态保持不变`);
  };

  return (
    <div className="panel">
      <div className="card">
        <h2>操作与撤销（撤销范围不超过本次操作）</h2>
        <p className="hint" style={{ color: 'var(--muted)', marginTop: 0 }}>
          粘贴成功格共享一个批次，可整批撤销；冲突逐格覆盖各自独立，只影响单格；
          撤销采用“过滤本操作事件 → 从基线整体重放”，其他标签页的并发实做不会被抹去，关账列也不会被解开。
        </p>
        <div data-testid="ops-list">
          {ops.length === 0 && <div className="empty-note">暂无叠加操作（基线数据不可撤销）</div>}
          {opsView.map((op) => {
            const remote = op.tabId !== store.tabId;
            return (
              <div className={`op-row ${remote ? 'remote' : ''}`} key={op.opId} data-testid={`op-${op.kind}`}>
                <div className="info">
                  <div>
                    <b>{op.label}</b>（{KIND_LABEL[op.kind]} · {op.eventCount} 格）
                  </div>
                  <div className="time">
                    {new Date(op.at).toLocaleTimeString()} · 来源 {op.tabId}
                    {remote ? '（另一标签页）' : '（本标签页）'}
                  </div>
                </div>
                <button
                  className="danger"
                  disabled={remote}
                  title={remote ? '其他标签页的操作只能由该标签页撤销' : '撤销该操作'}
                  onClick={() => undo(op.opId, op.label)}
                  data-testid={`undo-${op.opId}`}
                >
                  {remote ? '远端操作' : '撤销'}
                </button>
              </div>
            );
          })}
          {ops.length > opsView.length && (
            <div className="empty-note">仅展示最近 {opsView.length} 条，共 {ops.length} 条操作</div>
          )}
        </div>
      </div>
    </div>
  );
}
