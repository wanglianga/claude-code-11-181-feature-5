import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StoreContext } from './state/context';
import { GardenStore } from './state/GardenStore';
import { useEngineState } from './state/useEngineState';
import VirtualGrid, { type LocateTarget } from './components/VirtualGrid';
import ConflictDialog from './components/ConflictDialog';
import RegisterView from './views/RegisterView';
import TodoView from './views/TodoView';
import OpsView from './views/OpsView';
import PickupView from './views/PickupView';
import { PickupSession, installPickupDebug } from './state/pickupSession';
import { ensureOfflineShell, useOfflineShell, type ShellState } from './state/shell';
import { buildDemoTsv, parseTsv } from './core/clipboard';
import { planPaste } from './core/engine';
import {
  BED_COUNT,
  CLOSE_DAY_INDEX,
  DAY_COUNT,
  DEFAULT_TODAY_INDEX,
  slotKey,
  type OverlayEvent,
  type PasteCellVerdict,
} from './core/types';

type Tab = 'grid' | 'register' | 'todo' | 'ops' | 'pickup';

declare global {
  interface Window {
    __gardenStore?: GardenStore;
    __gardenShell?: ShellState;
  }
}

interface DialogState {
  verdicts: PasteCellVerdict[];
  accepted: number;
}

export default function App() {
  const storeRef = useRef<GardenStore | null>(null);
  if (!storeRef.current) storeRef.current = new GardenStore();
  const store = storeRef.current;
  const sessionRef = useRef<PickupSession | null>(null);
  if (!sessionRef.current) sessionRef.current = new PickupSession();
  const pickup = sessionRef.current;
  const state = useEngineState(store);

  const [shell, setShell] = useState<ShellState>({ status: 'pending' });
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));

  useEffect(() => {
    void ensureOfflineShell();
    const onOnline = () => setOnline(navigator.onLine);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOnline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOnline);
    };
  }, []);
  const onShellChange = useCallback((s: ShellState) => setShell(s), []);
  useOfflineShell(onShellChange);

  const [hydrated, setHydrated] = useState(false);
  const [tab, setTab] = useState<Tab>('grid');
  const [gardener, setGardener] = useState(() => {
    try {
      return localStorage.getItem('garden-gardener') ?? '林畦';
    } catch {
      return '林畦';
    }
  });
  const [locate, setLocate] = useState<LocateTarget | null>(null);
  // “今天”下标提升到 App：切换标签页后待办视界不重置，保证季末登记联动可核对
  const [today, setToday] = useState(DEFAULT_TODAY_INDEX);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void store.hydrate().then(() => setHydrated(true));
  }, [store]);

  // 启动即恢复本班领用（供断网冷开在 1 秒内可办理）
  useEffect(() => {
    void pickup.hydrate();
  }, [pickup]);

  // 受控调试/自动化钩子：供 E2E 直接读取引擎有效记录与事件日志
  useEffect(() => {
    window.__gardenStore = store;
    installPickupDebug(pickup);
    return () => {
      delete window.__gardenStore;
    };
  }, [store, pickup]);

  useEffect(() => {
    try {
      localStorage.setItem('garden-gardener', gardener);
    } catch {
      /* 忽略 */
    }
  }, [gardener]);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  };

  const handleVerdicts = (verdicts: PasteCellVerdict[], source: 'paste' | 'register') => {
    if (source === 'paste') {
      const exec = store.runPaste(verdicts, gardener);
      const remaining = [...exec.rejected, ...exec.conflicts];
      showToast(`粘贴完成：成功 ${exec.accepted.length} 格，冲突 ${exec.conflicts.length}，拒绝 ${exec.rejected.length}`);
      if (remaining.length > 0) setDialog({ verdicts: remaining, accepted: exec.accepted.length });
    } else {
      const pending = verdicts.filter((v) => v.status !== 'ok');
      if (pending.length > 0) setDialog({ verdicts: pending, accepted: 0 });
    }
  };

  const overrideOne = (v: PasteCellVerdict) => {
    const ok = store.resolveOne(v, gardener);
    if (!ok) {
      showToast('该格已变为关账或被移除，覆盖跳过');
      return;
    }
    setDialog((d) =>
      d
        ? {
            ...d,
            verdicts: d.verdicts.filter(
              (x) => slotKey(x.bedId, x.day, x.slot) !== slotKey(v.bedId, v.day, v.slot),
            ),
          }
        : d,
    );
  };

  const overrideAll = () => {
    if (!dialog) return;
    const conflicts = dialog.verdicts.filter((v) => v.status === 'conflict');
    const n = store.resolveMany(conflicts, gardener);
    setDialog((d) => (d ? { ...d, verdicts: d.verdicts.filter((x) => x.status === 'rejected') } : d));
    showToast(`已批量覆盖 ${n} 个冲突格（每格独立操作，可单独撤销）`);
  };

  const locateVerdict = (v: PasteCellVerdict) => {
    setLocate({ bedId: v.bedId, day: v.day, slot: v.slot, nonce: Date.now() });
    setTab('grid');
    setDialog(null);
  };

  // ---------- 题目场景一键编排 ----------
  const scenarioPaste = () => {
    // 32 畦（行）× 24 天（列）共 768 格，锚点 D21 使 D31（关账列）落在粘贴范围内
    const tsv = buildDemoTsv(32, 24, 7);
    const cells = parseTsv(tsv, 5, CLOSE_DAY_INDEX - 10, 'observe', BED_COUNT, DAY_COUNT - 1);
    const verdicts = planPaste(store.getState(), cells);
    handleVerdicts(verdicts, 'paste');
    setTab('grid');
  };

  const scenarioNeighbor = () => {
    const bedId = 7;
    const day = 33;
    const events: OverlayEvent[] = [
      {
        kind: 'register',
        id: 'tab-neighbor-ev-actual',
        opId: 'tab-neighbor-op-actual',
        bedId,
        day,
        slot: 'actual',
        text: '邻页实做：已浇透井水 15L',
        at: Date.now(),
        tabId: 'tab-neighbor',
        gardener: '沈青',
        noteDay: day,
      },
      {
        kind: 'register',
        id: 'tab-neighbor-ev-observe',
        opId: 'tab-neighbor-op-observe',
        bedId,
        day,
        slot: 'observe',
        text: '邻页补交上周观察：叶片有虫孔',
        at: Date.now() + 1,
        tabId: 'tab-neighbor',
        gardener: '沈青',
        noteDay: day - 7, // 补录归原日期（上周）
      },
    ];
    store.injectRemote(events);
    setLocate({ bedId, day, slot: 'actual', nonce: Date.now() });
    setTab('grid');
    showToast('另一标签页已登记 Z1-07 的实做，并补交上周观察（归 D27）');
  };

  const copyScenarioTsv = async () => {
    const tsv = buildDemoTsv(32, 24, 7);
    try {
      await navigator.clipboard.writeText(tsv);
      showToast('已复制 32×24 TSV：在网格选中锚点后 Ctrl+V 即可粘贴');
    } catch {
      showToast('浏览器拒绝剪贴板访问，请改用「场景①」按钮');
    }
  };

  const stats = useMemo(
    () => ({ events: state.events.length, ops: state.ops.size, version: state.version }),
    [state],
  );

  if (!hydrated) {
    return <div className="empty-note">正在从 IndexedDB 恢复叠加事件、重放确定性基线…</div>;
  }

  return (
    <StoreContext.Provider value={store}>
      <div className="app">
        <div className="topbar">
          <h1>🌱 园务台 · 畦务协调工作表</h1>
          <div className="tabs">
            {([
              ['grid', '工作表'],
              ['register', '登记/领畦'],
              ['todo', '待办小计'],
              ['ops', '操作与撤销'],
              ['pickup', '当班领用'],
            ] as Array<[Tab, string]>).map(([k, label]) => (
              <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)} data-testid={`tab-${k}`}>
                {label}
              </button>
            ))}
          </div>
          <div className="spacer" />
          <span className="pill">480 畦 × 60 天 × 3 类位置</span>
          <span className="pill" data-testid="event-counter">
            叠加事件 {stats.events} · 操作 {stats.ops}
          </span>
        </div>

        <div className="scenario-bar">
          <b>验证场景：</b>
          <button className="primary" onClick={scenarioPaste} data-testid="scenario-paste">
            ① 32×24 粘贴（含关账列 D31）
          </button>
          <button onClick={scenarioNeighbor} data-testid="scenario-neighbor">
            ② 另一标签页登记同畦实做 + 补交上周观察
          </button>
          <button onClick={copyScenarioTsv}>复制同款 TSV（手动 Ctrl+V）</button>
          <button onClick={() => setLocate({ bedId: 1, day: 0, slot: 'observe', nonce: Date.now() })}>
            跳到季首
          </button>
          <button
            onClick={() => setLocate({ bedId: BED_COUNT, day: DAY_COUNT - 1, slot: 'actual', nonce: Date.now() })}
          >
            跳到季末
          </button>
          <button
            className="danger"
            onClick={() => {
              void store.resetAll();
              showToast('叠加事件已清空，基线保留');
            }}
          >
            复位
          </button>
          <span className="hint">
            当前园友：{gardener} · 标签页 {store.tabId} · 关账列 D{CLOSE_DAY_INDEX + 1} 全员只读 ·{' '}
            {shell.status === 'ready' ? `离线壳 ${shell.buildId || '就绪'}` : shell.status === 'disabled' ? '开发模式（离线壳未启用）' : '离线壳准备中'}
          </span>
        </div>

        <div className="content">
          {tab === 'grid' && (
            <VirtualGrid
              store={store}
              state={state}
              gardener={gardener}
              locate={locate}
              onVerdicts={handleVerdicts}
              onToast={showToast}
            />
          )}
          {tab === 'register' && (
            <RegisterView
              store={store}
              gardener={gardener}
              setGardener={setGardener}
              onVerdicts={handleVerdicts}
              onToast={showToast}
            />
          )}
          {tab === 'todo' && (
            <TodoView
              store={store}
              today={today}
              onTodayChange={setToday}
              onLocate={(t) => {
                setLocate(t);
                setTab('grid');
              }}
            />
          )}
          {tab === 'ops' && <OpsView store={store} onToast={showToast} />}
          {tab === 'pickup' && (
            <PickupView store={store} session={pickup} shell={shell} online={online} onToast={showToast} />
          )}
        </div>

        {dialog && (
          <ConflictDialog
            verdicts={dialog.verdicts}
            acceptedCount={dialog.accepted}
            onOverrideOne={overrideOne}
            onOverrideAll={overrideAll}
            onLocate={locateVerdict}
            onClose={() => setDialog(null)}
          />
        )}
        {toast && <div className="toast" data-testid="toast">{toast}</div>}
      </div>
    </StoreContext.Provider>
  );
}
