import { readFileSync, readdirSync } from 'node:fs';

const PAGE_SIZE = 4096;

function readPidMap(): Map<number, number> {
  const map = new Map<number, number>();
  for (const entry of readdirSync('/proc')) {
    const pid = Number(entry);
    if (!pid) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // comm 可能含空格/括号，取最后一个 ')' 之后的字段
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(rest[1]);
      map.set(pid, ppid);
    } catch {
      /* 进程可能刚退出 */
    }
  }
  return map;
}

function isDescendant(pid: number, root: number, ppid: Map<number, number>): boolean {
  let cur = pid;
  for (let i = 0; i < 32 && cur; i++) {
    if (cur === root) return true;
    cur = ppid.get(cur) ?? 0;
  }
  return false;
}

/** 汇总浏览器进程树（browser + renderer/gpu 等子进程）的常驻内存字节数 */
export function sampleBrowserTreeRss(rootPid: number): number {
  const ppid = readPidMap();
  let total = 0;
  for (const pid of ppid.keys()) {
    if (pid !== rootPid && !isDescendant(pid, rootPid, ppid)) continue;
    try {
      const statm = readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ');
      total += Number(statm[1]) * PAGE_SIZE;
    } catch {
      /* 忽略已退出进程 */
    }
  }
  return total;
}

/** 枚举所有 chrome 进程树的根：comm 为 chrome* 且父进程不是 chrome* 的 PID */
export function findChromeRootPids(): number[] {
  const ppid = readPidMap();
  const roots: number[] = [];
  for (const pid of ppid.keys()) {
    try {
      const comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      if (!/^chrome/.test(comm)) continue;
      const parent = ppid.get(pid);
      let parentComm = '';
      if (parent) parentComm = readFileSync(`/proc/${parent}/comm`, 'utf8').trim();
      if (!/^chrome/.test(parentComm)) roots.push(pid);
    } catch {
      /* 忽略已退出进程 */
    }
  }
  return roots.sort((a, b) => a - b);
}

/** 找到 chrome 进程树的根；exclude 传入已知根以在多浏览器实例时选取新实例 */
export function findChromeRootPid(exclude: ReadonlySet<number> = new Set()): number {
  const roots = findChromeRootPids().filter((pid) => !exclude.has(pid));
  if (roots.length === 0) throw new Error('未找到 chrome 根进程');
  // 多个候选时取 PID 最小者（通常最先启动的是浏览器主进程）
  return Math.min(...roots);
}

export class MemorySampler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private peak = 0;
  private globalPeak = 0;
  constructor(private readonly rootPid: number, private readonly intervalMs = 250) {}

  start(): void {
    this.peak = sampleBrowserTreeRss(this.rootPid);
    this.globalPeak = this.peak;
    this.timer = setInterval(() => {
      const v = sampleBrowserTreeRss(this.rootPid);
      if (v > this.peak) this.peak = v;
      if (v > this.globalPeak) this.globalPeak = v;
    }, this.intervalMs);
  }

  baseline(): number {
    return sampleBrowserTreeRss(this.rootPid);
  }

  currentMiB(): number {
    return sampleBrowserTreeRss(this.rootPid) / (1024 * 1024);
  }

  /** 段内峰值增量（MiB），并把段峰值游标重置为当前值；全局峰值不受影响 */
  checkpoint(baseline: number, label: string): number {
    const inc = (this.peak - baseline) / (1024 * 1024);
    const now = sampleBrowserTreeRss(this.rootPid);
    console.log(`[内存分段] ${label}: 段内峰值增量 ${inc.toFixed(1)} MiB · 当前常驻 ${(now / (1024 * 1024)).toFixed(1)} MiB`);
    this.peak = now;
    return inc;
  }

  /** 全局峰值相对基线的增量（MiB），覆盖整个单会话流程 */
  peakIncrementMiB(baseline: number): number {
    return (this.globalPeak - baseline) / (1024 * 1024);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
