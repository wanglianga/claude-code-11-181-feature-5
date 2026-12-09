import { useEffect } from 'react';

/**
 * 离线壳注册：
 * - `ready` = Service Worker 已激活、当前页面已被壳缓存覆盖、断网冷开可用；
 * - 浏览器不支持时退化为「不可离线」，UI 必须如实标示，而不是假装离线可用。
 */
export type ShellState =
  | { status: 'disabled'; error: string }
  | { status: 'unsupported' }
  | { status: 'pending' }
  | { status: 'ready'; scope: string; buildId: string }
  | { status: 'failed'; error: string };

declare global {
  interface Window {
    __gardenShell?: ShellState;
    __gardenShellWaiters?: Array<() => void>;
  }
}

function publish(state: ShellState) {
  window.__gardenShell = state;
  const waiters = window.__gardenShellWaiters ?? [];
  window.__gardenShellWaiters = [];
  for (const fn of waiters) fn();
}

export async function ensureOfflineShell(): Promise<ShellState> {
  // 开发服务器（vite dev）不启用离线壳，避免缓存开发资源；preview/生产构建才注册。
  if (!import.meta.env.PROD) {
    publish({ status: 'disabled', error: '开发模式未启用离线壳，请用 npm run build && npm run preview 验证' });
    return window.__gardenShell!;
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    publish({ status: 'unsupported' });
    return window.__gardenShell!;
  }
  // 断网冷开时若已有接管页面的旧注册，注册请求可能取不到脚本；退回使用现有注册与壳缓存。
  const existingReady = async (): Promise<boolean> => {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      if (!navigator.serviceWorker.controller) return false;
      const keys = await caches.keys();
      return regs.length > 0 && keys.some((k) => k.startsWith('garden-shell-'));
    } catch {
      return false;
    }
  };
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    // 首装时主动 activate，缩短「可以断网」的判定时间
    if (reg.installing) {
      await new Promise<void>((resolve) => {
        const worker = reg.installing!;
        const done = () => {
          if (worker.state === 'activated' || worker.state === 'redundant') resolve();
        };
        worker.addEventListener('statechange', done);
        done();
      });
    }
    if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
    // 等壳缓存登记完成（SW 激活后缓存写入是异步的，直接查 cache 可能过早）
    await navigator.serviceWorker.ready;
    const keys = await caches.keys();
    const hasShell = keys.some((k) => k.startsWith('garden-shell-'));
    if (!hasShell && reg.active) {
      const ctl = await new Promise<boolean>((resolve) => {
        if (navigator.serviceWorker.controller) return resolve(true);
        const t = setTimeout(() => resolve(false), 1500);
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            clearTimeout(t);
            resolve(true);
          },
          { once: true },
        );
      });
      if (!ctl) {
        publish({ status: 'failed', error: '壳缓存未就绪，请稍后重试' });
        return window.__gardenShell!;
      }
    }
    // 向当前接管页面的 Service Worker 查询本次发布版；用于核对「同一发布版」冷开。
    const buildId = await queryShellBuildId();
    const state: ShellState = { status: 'ready', scope: reg.scope, buildId };
    publish(state);
    return state;
  } catch (err) {
    if (await existingReady()) {
      const buildId = await queryShellBuildId();
      const state: ShellState = { status: 'ready', scope: '/', buildId };
      publish(state);
      return state;
    }
    const state: ShellState = { status: 'failed', error: (err as Error)?.message ?? '注册失败' };
    publish(state);
    return state;
  }
}

function queryShellBuildId(): Promise<string> {
  return new Promise((resolve) => {
    const ctrl = navigator.serviceWorker.controller;
    if (!ctrl) return resolve('');
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(''), 800);
    ch.port1.onmessage = (ev: MessageEvent<{ buildId?: string }>) => {
      clearTimeout(timer);
      resolve(ev.data?.buildId ?? '');
    };
    ctrl.postMessage({ type: 'VERSION' }, [ch.port2]);
  });
}

export function useOfflineShell(onChange: (s: ShellState) => void) {
  useEffect(() => {
    let cancelled = false;
    const waitFor = (done: (s: ShellState) => void) => {
      if (window.__gardenShell) return done(window.__gardenShell);
      const fn = () => {
        if (!cancelled && window.__gardenShell) done(window.__gardenShell);
      };
      window.__gardenShellWaiters = window.__gardenShellWaiters ?? [];
      window.__gardenShellWaiters.push(fn);
      fn();
    };
    void ensureOfflineShell().then((s) => {
      if (!cancelled) onChange(s);
    });
    // 若已有结果（比如另一次注册先完成），也回填一次
    waitFor((s) => {
      if (!cancelled) onChange(s);
    });
    return () => {
      cancelled = true;
    };
  }, [onChange]);
}
