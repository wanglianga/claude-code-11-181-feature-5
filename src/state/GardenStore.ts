import { generateBaseline } from '../core/baseline';
import {
  commitEvent,
  createEngineState,
  executePaste,
  replay,
  resolveConflictOne,
  undoOp,
  type ActorCtx,
  type EngineState,
  type PasteExecution,
} from '../core/engine';
import type { OverlayEvent, PasteCellVerdict } from '../core/types';
import { clearEvents, loadEvents, saveEvents } from '../core/idb';

type SyncMessage =
  | { type: 'events'; from: string; events: OverlayEvent[] }
  | { type: 'snapshot'; from: string; events: OverlayEvent[] };

const CHANNEL = 'garden-desk-sync-v1';
const LS_FALLBACK = 'garden-desk-sync-msg-v1';

function makeTabId(): string {
  try {
    const existing = sessionStorage.getItem('garden-tab-id');
    if (existing) return existing;
    const id = `tab-${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem('garden-tab-id', id);
    return id;
  } catch {
    return `tab-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export class GardenStore {
  readonly tabId = makeTabId();
  private state: EngineState;
  private listeners = new Set<() => void>();
  private channel: BroadcastChannel | null = null;
  private seq = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private hydrated = false;

  constructor() {
    const baseline = generateBaseline();
    this.state = createEngineState(baseline);
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL);
      this.channel.onmessage = (ev: MessageEvent<SyncMessage>) => this.onRemote(ev.data);
    } else {
      window.addEventListener('storage', (ev) => {
        if (ev.key === LS_FALLBACK && ev.newValue) {
          try {
            this.onRemote(JSON.parse(ev.newValue) as SyncMessage);
          } catch {
            /* 忽略无法解析的消息 */
          }
        }
      });
    }
  }

  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    const events = await loadEvents();
    this.state = replay(this.state.baseline, events);
    this.hydrated = true;
    this.emit();
  }

  getState = (): EngineState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  actor(gardener: string): ActorCtx {
    return {
      tabId: this.tabId,
      gardener,
      now: Date.now(),
      newId: () => `${this.tabId}-${++this.seq}-${Date.now().toString(36)}`,
    };
  }

  /**
   * useSyncExternalStore 依赖快照引用变化：原地 mutation 后必须给出新的顶层引用，
   * 否则 React 认为状态未变而跳过重渲染（Map 内容已变但引用相等）。
   */
  private bump(): void {
    this.state = { ...this.state };
  }

  /** 本地提交一批事件（同 op 或不同 op 均可），落盘并广播 */
  applyLocal(events: OverlayEvent[]): void {
    if (events.length === 0) return;
    for (const e of events) commitEvent(this.state, e);
    this.bump();
    this.persist();
    this.post({ type: 'events', from: this.tabId, events });
    this.emit();
  }

  /** 本地撤销：过滤本 op 事件后整体重放，广播快照让其他标签页对齐 */
  undoLocal(nextEvents: OverlayEvent[]): void {
    this.state = replay(this.state.baseline, nextEvents);
    this.persist();
    this.post({ type: 'snapshot', from: this.tabId, events: nextEvents });
    this.emit();
  }

  /** 粘贴执行：成功格作为同一批次提交，拒绝/冲突清单返回给 UI */
  runPaste(verdicts: PasteCellVerdict[], gardener: string): PasteExecution {
    const exec = executePaste(this.state, verdicts, this.actor(gardener));
    this.bump();
    this.persist();
    this.post({ type: 'events', from: this.tabId, events: exec.events });
    this.emit();
    return exec;
  }

  /** 冲突格逐格覆盖：独立 opId，撤销范围仅限该格 */
  resolveOne(v: PasteCellVerdict, gardener: string): boolean {
    const r = resolveConflictOne(this.state, v, this.actor(gardener));
    if ('skipped' in r) return false;
    this.bump();
    this.persist();
    this.post({ type: 'events', from: this.tabId, events: [r.event] });
    this.emit();
    return true;
  }

  /** 批量覆盖：逐格仍是独立 opId（可单独撤销），但只触发一次渲染与一次广播 */
  resolveMany(verdicts: PasteCellVerdict[], gardener: string): number {
    const events: OverlayEvent[] = [];
    for (const v of verdicts) {
      if (v.status !== 'conflict') continue;
      const r = resolveConflictOne(this.state, v, this.actor(gardener));
      if (!('skipped' in r)) events.push(r.event);
    }
    if (events.length === 0) return 0;
    this.bump();
    this.persist();
    this.post({ type: 'events', from: this.tabId, events });
    this.emit();
    return events.length;
  }

  /** 撤销一个操作：重放后广播快照；并发实做保留、关账状态不变 */
  undoById(opId: string): void {
    const next = undoOp(this.state, opId);
    if (next === this.state) return;
    this.state = next;
    this.persist();
    this.post({ type: 'snapshot', from: this.tabId, events: this.state.events });
    this.emit();
  }

  /** 测试/演示：以“另一标签页”身份注入事件，走与真实广播完全相同的合并路径 */
  injectRemote(events: OverlayEvent[]): void {
    const from = events[0]?.tabId ?? 'tab-neighbor';
    this.onRemote({ type: 'events', from, events });
  }

  async resetAll(): Promise<void> {
    this.state = createEngineState(this.state.baseline);
    await clearEvents();
    this.post({ type: 'snapshot', from: this.tabId, events: [] });
    this.emit();
  }

  private onRemote(msg: SyncMessage): void {
    if (!msg || msg.from === this.tabId) return;
    const known = new Set(this.state.events.map((e) => e.id));
    if (msg.type === 'events') {
      const fresh = msg.events.filter((e) => !known.has(e.id));
      if (fresh.length === 0) return;
      // 整体重放，保证多标签页事件顺序最终一致
      const merged = [...this.state.events, ...fresh].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      this.state = replay(this.state.baseline, merged);
    } else {
      const incomingIds = new Set(msg.events.map((e) => e.id));
      const mine = this.state.events.filter((e) => !incomingIds.has(e.id) && e.tabId === this.tabId);
      const merged = [...msg.events, ...mine].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      this.state = replay(this.state.baseline, merged);
    }
    this.persist();
    this.emit();
  }

  private post(msg: SyncMessage): void {
    if (this.channel) {
      this.channel.postMessage(msg);
    } else {
      try {
        localStorage.setItem(LS_FALLBACK, JSON.stringify({ ...msg, _nonce: Math.random() }));
      } catch {
        /* 配额不足时放弃兜底通道，主通道仍可用 */
      }
    }
  }

  private persist(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    const snapshot = this.state.events;
    this.saveTimer = setTimeout(() => {
      void saveEvents(snapshot);
    }, 150);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }
}
