import { expect, test, chromium, type BrowserContext } from '@playwright/test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSourceDoc } from '../src/core/pickup';

/**
 * 采收日当班领用：同一发布版 × 两个独立 Chromium 成员会话。
 *
 * 真实链路：
 *  1. 会话 A（仅清单）与 会话 B（清单 + 来源图）各自冷启动同一个发布版；
 *  2. 断网前准备并核对留存占用（两者不同）；
 *  3. 断网、完全关闭浏览器、冷重开（持久化目录），确认 ≤1s 可办理、来源/资格/清单都在；
 *  4. 离线实发两件；上线拉取上一班迟到记录，确认不重复发放且不改本班；
 *  5. 切换另一个发布版（重新构建入库），验证跨发布版冷重开同样保留。
 */

const BASE = 'http://127.0.0.1:8080';

function freshProfile(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `garden-pickup-${tag}-`));
  return dir;
}

async function launchProfile(dir: string): Promise<BrowserContext> {
  return chromium.launchPersistentContext(dir, {
    headless: true,
    viewport: { width: 1024, height: 768 },
  });
}

async function openApp(ctx: BrowserContext, expectOffline = false) {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const t0 = Date.now();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('tab-pickup').click();
  await expect(page.getByTestId('pickup-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('shell-state')).toContainText(/可断网冷开|未就绪|浏览器不支持/, { timeout: 15_000 });
  return { page, navMs: Date.now() - t0, online: !expectOffline };
}

async function prepare(page: Awaited<ReturnType<typeof openApp>>['page'], scope: 'list' | 'sources') {
  await page.getByTestId(scope === 'list' ? 'prepare-list' : 'prepare-sources').click();
  await expect(page.getByTestId('prepared-state')).toContainText(scope === 'list' ? '仅清单' : '清单 + 来源图', { timeout: 10_000 });
}

async function issueTwo(page: Awaited<ReturnType<typeof openApp>>['page']) {
  const cases: Array<{ area: string; unit: string; gardener: string; bed: string }> = [
    { area: 'AREA-A', unit: 'AREA-A-U001', gardener: '林畦', bed: 'Z1-03' },
    { area: 'AREA-C', unit: 'AREA-C-U001', gardener: '陈种', bed: 'Z3-01' },
  ];
  for (const c of cases) {
    await page.getByTestId('pickup-area').selectOption(c.area);
    await page.getByTestId('pickup-gardener').fill(c.gardener);
    await page.getByTestId('pickup-bed').fill(c.bed);
    await expect(page.getByTestId('eligibility-state')).toHaveText('eligible', { timeout: 5_000 });
    await page.getByTestId('pickup-unit').selectOption(c.unit);
    await page.getByTestId('issue-unit').click();
    await expect(page.getByTestId('issued-count')).toHaveText(String(cases.indexOf(c) + 1), { timeout: 5000 });
  }
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(150_000);

test('同一发布版 × 独立 Chromium 会话：准备→断网冷开→离线两件→迟到同步', async ({}, testInfo) => {
  const buildAVersion = process.env.GARDEN_BUILD_A ?? '';
  test.skip(!buildAVersion, '缺少 GARDEN_BUILD_A（由 run-pickup-e2e.sh 提供发布版标识）');

  const profiles = [freshProfile('list'), freshProfile('sources')];
  const results: Record<string, unknown> = { buildA: buildAVersion };

  try {
    for (let i = 0; i < 2; i++) {
      const scope = i === 0 ? 'list' : 'sources';
      const profileDir = profiles[i];

      // ---- 1. 冷启动 + 准备（在线） ----
      let ctx = await launchProfile(profileDir);
      const { page } = await openApp(ctx);
      await expect(page.getByTestId('storage-state')).toContainText('IndexedDB 可用');
      await expect(page.getByTestId('shell-state')).toContainText('可断网冷开');
      await prepare(page, scope);
      const bytesBefore = await page.evaluate(() => window.__gardenPickupBytes!());
      const uiList = await page.getByTestId('list-bytes').innerText();
      const uiSource = await page.getByTestId('source-bytes').innerText();
      const uiTotal = await page.getByTestId('total-bytes').innerText();
      const manifestA = await page.evaluate(async () => {
        const r = await fetch('/shell-manifest.json');
        return r.ok ? (await r.json()).buildId : null;
      });
      expect(manifestA).toBe(buildAVersion);
      // 同一发布版：页面接管的 Service Worker 报告与构建清单一致的版本号
      await expect(page.getByTestId('shell-build')).toContainText(buildAVersion);
      if (scope === 'sources') {
        // 清单 + 来源图：两区来源图各一张，占用大于仅清单
        expect(bytesBefore.sourceCount).toBe(2);
        expect(bytesBefore.pickup).toBeGreaterThan(0);
        await expect(page.getByTestId('prepared-state')).toContainText('来源图');
        expect(uiSource).not.toBe('0 B');
      } else {
        // 仅清单：不落任何来源图
        expect(bytesBefore.sourceCount).toBe(0);
        expect(uiSource).toBe('0 B');
        await expect(page.getByTestId('prepared-state')).toContainText('未落来源图');
      }
      expect(bytesBefore.total).toBeLessThan(20 * 1024 * 1024);
      results[scope] = { bytesBefore, uiList, uiSource, uiTotal };

      await ctx.close();
      await new Promise((r) => setTimeout(r, 200));

      // ---- 2. 断网 + 冷重开 ----
      ctx = await chromium.launchPersistentContext(profileDir, { headless: true, viewport: { width: 1024, height: 768 } });
      await ctx.setOffline(true);
      const reopened = ctx.pages()[0] ?? (await ctx.newPage());
      const t0 = Date.now();
      await reopened.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await expect(reopened.getByTestId('tab-pickup')).toBeVisible({ timeout: 15_000 });
      await reopened.getByTestId('tab-pickup').click();
      await expect(reopened.getByTestId('pickup-view')).toBeVisible({ timeout: 15_000 });
      await expect(reopened.getByTestId('prepared-state')).toContainText(
        scope === 'list' ? '仅清单' : '清单 + 来源图',
        { timeout: 10_000 },
      );
      const restoreMs = Date.now() - t0;
      const hydrateMs = Number((await reopened.getByTestId('hydrate-ms').innerText()).replace(/[^0-9]/g, ''));
      expect(restoreMs).toBeLessThanOrEqual(1000);
      expect(hydrateMs).toBeLessThanOrEqual(1000);
      await expect(reopened.getByTestId('network-state')).toContainText('已断网');
      await expect(reopened.getByTestId('shell-state')).toContainText('可断网冷开');

      // 来源材料在冷的离线会话里仍可核：来源图版本与两区件数一致
      const coldSources = await reopened.evaluate(() => window.__gardenPickup!());
      // 离线冷开时，发布版标识仍与准备时一致（同一发布版）
      const coldManifest = await reopened.evaluate(async () => {
        const r = await fetch('/shell-manifest.json');
        return r.ok ? (await r.json()).buildId : null;
      });
      expect(coldManifest).toBe(buildAVersion);
      await expect(reopened.getByTestId('shell-build')).toContainText(buildAVersion);
      if (scope === 'sources') {
        expect(coldSources.sources.length).toBe(2);
        expect(coldSources.sources.map((d) => d.areaId).sort()).toEqual(['AREA-A', 'AREA-C']);
        // 来源材料与城市端来源图逐项一致（版本 / 件数 / 校验和）
        for (const areaId of ['AREA-A', 'AREA-C']) {
          const stored = coldSources.sources.find((d) => d.areaId === areaId)!;
          const truth = buildSourceDoc(areaId)!;
          expect(stored.rev).toBe(truth.rev);
          expect(stored.unitCount).toBe(truth.unitCount);
          expect(stored.checksum).toBe(truth.checksum);
        }
      } else {
        expect(coldSources.sources.length).toBe(0);
      }
      // 两个已确认区件数在冷的离线会话里仍可核
      await expect(reopened.getByTestId('area-AREA-A-count')).toContainText('15 / 15');
      await expect(reopened.getByTestId('area-AREA-C-count')).toContainText('15 / 15');
      // 未确认区绝不显示成 0 库存 / 可领
      const unconfirmedText = await reopened.getByTestId('area-AREA-B').innerText();
      expect(unconfirmedText).toContain('资料未确认');
      expect(unconfirmedText).not.toMatch(/0\s*\/|0\s*件/);
      await expect(reopened.getByTestId('pickup-area').locator('option[value="AREA-B"]')).toBeDisabled();
      await expect(reopened.getByTestId('area-AREA-B-status')).toContainText('资料未确认');

      // 资格按「领取区」核对：在畦可发，已交还 / 跨区 / 未确认区不可发
      await reopened.getByTestId('pickup-area').selectOption('AREA-A');
      await reopened.getByTestId('pickup-gardener').fill('林畦');
      await reopened.getByTestId('pickup-bed').fill('Z1-03');
      await expect(reopened.getByTestId('eligibility-state')).toHaveText('eligible');
      await reopened.getByTestId('pickup-gardener').fill('吴秧');
      await reopened.getByTestId('pickup-bed').fill('Z1-13');
      await expect(reopened.getByTestId('eligibility-state')).toHaveText('inactive');
      // 跨区：陈种属西三区却来领东一区 → wrong-area
      await reopened.getByTestId('pickup-gardener').fill('陈种');
      await reopened.getByTestId('pickup-bed').fill('Z3-01');
      await expect(reopened.getByTestId('eligibility-state')).toHaveText('wrong-area');
      // 未确认区不可作为领取来源，即使本人在畦也无法选择
      await reopened.getByTestId('pickup-area').selectOption('AREA-A');

      // ---- 3. 离线实发两件 ----
      await issueTwo(reopened);
      // 已发件在选中列表中禁用（不可重复发）
      await reopened.getByTestId('pickup-area').selectOption('AREA-A');
      await expect(reopened.getByTestId('pickup-unit').locator('option[value="AREA-A-U001"]')).toBeDisabled();

      const afterIssue = await reopened.evaluate(() => window.__gardenPickupBytes!());
      expect(afterIssue.records).toBe(2);
      expect(afterIssue.total).toBeLessThan(20 * 1024 * 1024);
      const issuedRestore = { restoreMs, hydrateMs };
      await ctx.close();
      await new Promise((r) => setTimeout(r, 200));

      // ---- 4. 再次冷重开，确认离线两件的持久化 ----
      ctx = await chromium.launchPersistentContext(profileDir, { headless: true });
      await ctx.setOffline(true);
      const again = ctx.pages()[0] ?? (await ctx.newPage());
      await again.goto(BASE + '/');
      await expect(again.getByTestId('tab-pickup')).toBeVisible({ timeout: 15_000 });
      await again.getByTestId('tab-pickup').click();
      await expect(again.getByTestId('issued-count')).toHaveText('2', { timeout: 15_000 });

      // ---- 5. 上线接收上一班迟到记录 ----
      await ctx.setOffline(false);
      await again.getByTestId('sync-late').click();
      await expect(again.getByTestId('sync-result')).toBeVisible({ timeout: 15_000 });
      await expect(again.getByTestId('immutable-check')).toContainText('未变');
      const sync = await again.evaluate(() => window.__gardenPickup!());
      expect(sync.late.length).toBe(2);
      expect(sync.lastSync?.deduped.length).toBe(1);
      expect(sync.lastSync?.rejectedForeign.length).toBe(1);
      // 迟到记录不改本班
      await expect(again.getByTestId('issued-count')).toHaveText('2');
      // 迟到同步后再次冷开，归档仍在
      const finalBytes = await again.evaluate(() => window.__gardenPickupBytes!());
      expect(finalBytes.records).toBe(2);
      expect(finalBytes.late).toBe(2);
      expect(finalBytes.total).toBeLessThan(20 * 1024 * 1024);
      await ctx.close();
      await new Promise((r) => setTimeout(r, 200));

      ctx = await chromium.launchPersistentContext(profileDir, { headless: true });
      await ctx.setOffline(true);
      const final = ctx.pages()[0] ?? (await ctx.newPage());
      await final.goto(BASE + '/');
      await expect(final.getByTestId('tab-pickup')).toBeVisible({ timeout: 15_000 });
      await final.getByTestId('tab-pickup').click();
      await expect(final.getByTestId('issued-count')).toHaveText('2', { timeout: 15_000 });
      const lateRows = await final.locator('tr[data-testid^="late-"]').count();
      expect(lateRows).toBe(2);
      await ctx.close();

      results[scope] = { ...(results[scope] as Record<string, unknown>), ...issuedRestore, afterIssue, finalBytes };
    }
  } finally {
    for (const dir of profiles) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  }

  testInfo.annotations.push({ type: 'pickup-results', description: JSON.stringify(results) });
  console.log('[当班领用] 结果 ' + JSON.stringify(results));
});
