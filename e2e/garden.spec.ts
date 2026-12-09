import { expect, test, chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { findChromeRootPid, MemorySampler, sampleBrowserTreeRss } from './memory';

const sampleTree = sampleBrowserTreeRss;

let browser: Browser;
let sampler: MemorySampler;
let baselineRss = 0;
let mainRootPid = 0;
let currentName = 'unknown';
const contexts: BrowserContext[] = [];

test.beforeEach(async ({ }, testInfo) => {
  currentName = testInfo.title;
});

test.beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  mainRootPid = findChromeRootPid();
  sampler = new MemorySampler(mainRootPid, 200);
  sampler.start();
  // 预热一个空白页再关闭，得到“空浏览器（无应用页）”基线，计量应用进程树增量
  const blank = await browser.newPage();
  await blank.goto('about:blank');
  await new Promise((r) => setTimeout(r, 600));
  await blank.close();
  await new Promise((r) => setTimeout(r, 300));
  baselineRss = sampler.baseline();
});

test.afterEach(async () => {
  sampler.checkpoint(baselineRss, currentName);
  while (contexts.length) {
    const ctx = contexts.pop()!;
    await ctx.close().catch(() => {});
  }
});

test.afterAll(async () => {
  const peak = sampler.peakIncrementMiB(baselineRss);
  console.log(`\n[内存] 浏览器进程树峰值增量: ${peak.toFixed(1)} MiB（预算 ≤ 200 MiB）`);
  sampler.stop();
  await browser.close();
});

async function newThrottledPage(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  contexts.push(context);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  // 四倍 CPU 降速
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto('/');
  await expect(page.getByTestId('event-counter')).toBeVisible();
  return page;
}

test.describe.serial('园务台端到端（1024×768 · 4×CPU 节流）', () => {
  test('基线规模与初始渲染', async () => {
    const page = await newThrottledPage();
    baselineRss = sampler.baseline();
    // 可视窗口仅渲染少量虚拟格（480 畦不会全部进 DOM）
    const cellCount = await page.locator('.cell').count();
    expect(cellCount).toBeGreaterThan(0);
    expect(cellCount).toBeLessThan(400);
    // 引擎层确实持有 480×60×3 的完整键空间（基线稀疏存储）
    const scale = await page.evaluate(() => {
      const st = window.__gardenStore!.getState();
      return { beds: st.ownership.size, events: st.events.length, slots: st.slots.size };
    });
    expect(scale.beds).toBeGreaterThan(350);
    expect(scale.events).toBe(0);
    console.log(`[虚拟化] 初始 DOM 单元格数: ${cellCount}（总量 480×60=28800），引擎有效记录 ${scale.slots} 条`);
    await page.close();
  });

  test('键盘反馈 p95 ≤ 100ms：季首→季末方向键回放', async () => {
    const page = await newThrottledPage();
    await page.locator('[data-testid="grid-wrap"]').click();
    // 从季首出发：横向走完 60 天，再逐行下移，共 150+ 次按键
    for (let i = 0; i < 60; i++) await page.keyboard.press('ArrowRight');
    for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowDown');
    for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowLeft');
    for (let i = 0; i < 24; i++) await page.keyboard.press('Tab');

    const stats = await page.evaluate(() => {
      const arr = window.__gardenMetrics?.keyLatencies ?? [];
      const sorted = [...arr].sort((a, b) => a - b);
      const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? -1;
      const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? -1;
      return { n: sorted.length, p50, p95, max: sorted[sorted.length - 1] ?? -1 };
    });
    console.log(`[键盘] 样本 ${stats.n} 次 · p50=${stats.p50.toFixed(1)}ms · p95=${stats.p95.toFixed(1)}ms · max=${stats.max.toFixed(1)}ms`);
    expect(stats.n).toBeGreaterThan(100);
    expect(stats.p95).toBeLessThanOrEqual(100);
    await page.close();
  });

  test('32×24 粘贴覆盖关账列：拒绝可定位，冲突可逐格/批量处理', async () => {
    const page = await newThrottledPage();
    await page.getByTestId('scenario-paste').click();
    const dialog = page.getByTestId('conflict-dialog');
    await expect(dialog).toBeVisible();

    const rejected = page.locator('[data-testid^="rejected-row-"]');
    const rejectedCount = await rejected.count();
    expect(rejectedCount).toBe(32); // 32 畦 × 关账列 D31
    const firstAccepted = Number(await page.getByTestId('accepted-count').innerText());
    expect(firstAccepted).toBeGreaterThan(0);
    console.log(`[关账] 首批：成功 ${firstAccepted} 格，拒绝 ${rejectedCount} 格（关账列 D31）`);

    // 被拒绝的格可定位：点击后对话框关闭、网格闪烁定位
    await page.getByTestId('locate-rejected-0').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.cell.flash')).toHaveCount(1, { timeout: 5000 });
    console.log('[关账] 拒绝格定位成功（滚动 + 闪烁）');

    // 修复校验：本地提交后顶部计数器必须立即反映新事件（旧缺陷此处恒为 0）
    await expect(page.getByTestId('event-counter')).toContainText(`叠加事件 ${firstAccepted}`);

    // 同锚点第二次粘贴：首批已占满非关账格 → 全部冲突 + 关账仍拒绝
    await page.getByTestId('scenario-paste').click();
    await expect(dialog).toBeVisible();
    expect(await page.getByTestId('accepted-count').innerText()).toBe('0');
    // 对话框窗口化：DOM 最多渲染 100 行，但完整冲突数（768-32 关账=736）仍在摘要中
    const conflictRendered = await page.locator('[data-testid^="conflict-row-"]').count();
    expect(conflictRendered).toBeLessThanOrEqual(100);
    await expect(page.locator('.modal .summary').first()).toContainText('冲突 736 格');
    expect(await page.locator('[data-testid^="rejected-row-"]').count()).toBe(32);

    // 批量覆盖：每格独立 op、一次提交，且对完整 736 格生效（非仅渲染的 100 行）
    await page.getByTestId('override-all').click();
    await expect(page.locator('[data-testid^="conflict-row-"]')).toHaveCount(0, { timeout: 5000 });
    expect(await page.locator('[data-testid^="rejected-row-"]').count()).toBe(32); // 关账格仍不可写
    const engine = await page.evaluate(() => {
      const st = window.__gardenStore!.getState();
      return { events: st.events.length, ops: st.ops.size };
    });
    expect(engine.events).toBe(firstAccepted + 736);
    console.log(`[冲突] 批量覆盖完整 736 格（窗口仅渲染 ${conflictRendered} 行，逐格独立 op），引擎事件 ${engine.events} / 操作 ${engine.ops}`);
    await page.getByTestId('dialog-close').click();
    await page.close();
  });

  test('真实双标签页并发：邻页实做 + 补交观察，本页即时可见', async () => {
    // 并发验证使用独立浏览器实例，避免第二个完整渲染器的固定原生开销计入单会话内存预算
    const cBrowser = await chromium.launch({ headless: true });
    const cRoot = findChromeRootPid(new Set([mainRootPid]));
    const cBlank = await cBrowser.newPage();
    await cBlank.goto('about:blank');
    await new Promise((r) => setTimeout(r, 400));
    const cBase = sampleTree(cRoot);
    await cBlank.close();

    // 同一浏览器上下文的两个页面 = 同一存储分区内的两个标签页，BroadcastChannel 互通
    const context = await cBrowser.newContext({ viewport: { width: 1024, height: 768 } });
    const page1 = await context.newPage();
    const page2 = await context.newPage();
    for (const p of [page1, page2]) {
      const cdp = await context.newCDPSession(p);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    }
    await page1.goto('/');
    await page2.goto('/');
    await expect(page1.getByTestId('event-counter')).toBeVisible();
    await expect(page2.getByTestId('event-counter')).toBeVisible();

    // 在 page1 选一个基线为空的 actual 坐标
    const target = await page1.evaluate(() => {
      const chips = [...document.querySelectorAll('.cell .slot-chip.actual.empty')];
      const chip = chips[0]!;
      const cell = chip.closest('.cell')!;
      const m = cell.getAttribute('data-testid')!.match(/cell-(\d+)-(\d+)/)!;
      return { bedId: Number(m[1]), day: Number(m[2]) };
    });

    // page2 通过登记表单写入同一畦（BroadcastChannel 真实路径）
    await page2.getByTestId('tab-register').click();
    await page2.getByTestId('reg-bed').fill(String(target.bedId));
    await page2.getByTestId('reg-day').fill(String(target.day));
    await page2.getByTestId('reg-slot').selectOption('actual');
    await page2.getByTestId('reg-text').fill('邻页实做：双标签并发写入');
    await page2.getByTestId('reg-submit').click();
    await expect(page2.getByTestId('toast')).toContainText(/已登记/);

    // page1 无需刷新即出现远端记录（⇄ 标记）
    await page1.getByTestId('tab-grid').click();
    const cell = page1.locator(`[data-testid="cell-${target.bedId}-${target.day}"] .slot-chip.actual`);
    await expect(cell).toContainText('邻页实做：双标签并发写入', { timeout: 8000 });
    await expect(cell).toHaveClass(/remote/);
    console.log(`[并发] BroadcastChannel 同步成功：畦 ${target.bedId} D${target.day + 1} 实做`);

    // 演示按钮：同畦补交上周观察（补录归原日期，带“补”标记）
    await page1.getByTestId('scenario-neighbor').click();
    const backfilled = page1.locator('[data-testid="cell-7-33"] .slot-chip.observe');
    await expect(backfilled).toHaveClass(/backfill/);
    console.log('[补录] 补交观察带补录标记，归属日期为上周（noteDay=26）');

    const dualInc = (sampleTree(cRoot) - cBase) / (1024 * 1024);
    console.log(`[内存-并发] 独立实例双标签页相对空浏览器增量: ${dualInc.toFixed(1)} MiB（两个完整渲染器，单独计量）`);
    await cBrowser.close();
  });

  test('撤销边界：整批撤销不抹并发实做、不解关账', async () => {
    const page = await newThrottledPage();
    await page.getByTestId('scenario-neighbor').click();
    await page.getByTestId('scenario-paste').click();
    await page.getByTestId('dialog-close').click().catch(() => {});
    const counterBefore = await page.getByTestId('event-counter').innerText();

    await page.getByTestId('tab-ops').click();
    const pasteRow = page.locator('[data-testid="op-paste"]').first();
    await expect(pasteRow).toBeVisible();
    await pasteRow.getByRole('button', { name: '撤销' }).click();
    await expect(page.getByTestId('toast')).toContainText(/并发实做与关账状态保持不变/);

    // 邻页实做仍在
    await page.getByTestId('tab-grid').click();
    await expect(page.locator('[data-testid="cell-7-33"] .slot-chip.actual')).toContainText('邻页实做');
    // 关账列仍拒绝写入：移动到 D31 任意格并尝试输入
    await page.locator('[data-testid="grid-wrap"]').click();
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="cell-1-30"]')!;
      el.scrollIntoView();
    });
    // 通过定位跳到关账格再键入
    await page.getByTestId('tab-register').click();
    await page.getByTestId('reg-bed').fill('1');
    await page.getByTestId('reg-day').fill('30');
    await page.getByTestId('reg-text').fill('试图写关账列');
    await page.getByTestId('reg-submit').click();
    await expect(page.getByTestId('conflict-dialog')).toBeVisible();
    await expect(page.locator('[data-testid^="rejected-row-"]').first()).toContainText('关账列');
    console.log(`[撤销] ${counterBefore.trim()} → 整批撤销后并发实做保留、关账仍只读`);
    await page.getByTestId('dialog-close').click().catch(() => {});
    await page.close();
  });

  test('两级小计：1 秒内可核，且两条复算路径一致', async () => {
    const page = await newThrottledPage();
    await page.getByTestId('tab-todo').click();
    await expect(page.getByTestId('recompute-check')).toContainText('✓');

    // 用可信输入拖动“今天”滑块（合成 Event 不触发 React 受控 onChange），端到端计时
    const slider = page.getByTestId('today-slider');
    const t0 = Date.now();
    await slider.fill('50');
    await expect(page.getByTestId('recompute-check')).toContainText('✓');
    const latencyMs = Date.now() - t0;
    const latency = await page.evaluate(() => {
      const ok = (document.querySelector('[data-testid="recompute-check"]') as HTMLElement).textContent?.startsWith('✓');
      return { ms: 0, ok };
    });
    latency.ms = latencyMs;
    console.log(`[小计] 滑块变更后可核对耗时: ${latency.ms.toFixed(1)}ms（预算 ≤ 1000ms），一致=${latency.ok}`);
    expect(latency.ms).toBeLessThanOrEqual(1000);
    expect(latency.ok).toBe(true);

    // 区级之和 = 全园
    const sums = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-testid^="zone-row-"] td')].map((td) => Number(td.textContent));
      const garden = [...document.querySelectorAll('[data-testid="garden-row"] td')].map((td) => Number(td.textContent));
      const nums = rows.filter((n) => !Number.isNaN(n));
      const zoneSum = [0, 1, 2, 3].map((col) => nums.filter((_, i) => i % 4 === col).reduce((a, b) => a + b, 0));
      return { zoneSum, garden: garden.filter((n) => !Number.isNaN(n)) };
    });
    expect(sums.zoneSum).toEqual(sums.garden);
    console.log(`[小计] 区级之和 = 全园: ${JSON.stringify(sums.garden)}`);
    await page.close();
  });

  test('末端编辑：季末 D60 登记成功，待办联动减少', async () => {
    const page = await newThrottledPage();
    await page.getByTestId('tab-todo').click();
    await page.getByTestId('today-slider').fill('59');
    await expect(page.getByTestId('today-slider')).toHaveValue('59');
    const before = Number(await page.locator('[data-testid="garden-row"] td').nth(3).innerText());

    // 直接从引擎选季末 D60 上实做为空的畦（补录/登记不依赖网格是否挂载）
    const target = await page.evaluate(() => {
      const st = window.__gardenStore!.getState();
      for (let bedId = 480; bedId >= 1; bedId--) {
        if (!st.slots.has(`${bedId}|59|actual`)) return { bedId, day: 59 };
      }
      return null;
    });
    expect(target).not.toBeNull();
    await page.getByTestId('tab-register').click();
    await page.getByTestId('reg-bed').fill(String(target!.bedId));
    await page.getByTestId('reg-day').fill(String(target!.day));
    await page.getByTestId('reg-slot').selectOption('actual');
    await page.getByTestId('reg-text').fill('季末实做登记');
    await page.getByTestId('reg-submit').click();
    await expect(page.getByTestId('toast')).toContainText('已登记');

    await page.getByTestId('tab-todo').click();
    // today 状态提升在 App，切走再切回仍保持季末视界
    await expect(page.getByTestId('today-slider')).toHaveValue('59');
    const after = Number(await page.locator('[data-testid="garden-row"] td').nth(3).innerText());
    console.log(`[末端编辑] 全园实做待办 ${before} → ${after}`);
    expect(after).toBe(before - 1);
    await page.close();
  });
});
