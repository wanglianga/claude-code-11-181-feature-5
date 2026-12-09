import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// 在 vite build 之后为同一份发布版写入唯一构建号，并把壳缓存名与资源清单固化进 sw.js。
// 不改动源码：dist 中的 sw.js 自带占位符，这里按发布版替换。
const distDir = new URL('../dist/', import.meta.url).pathname.replace(/\/$/, '');

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, base, out);
    else out.push(relative(base, p).split('\\').join('/'));
  }
  return out;
}

const all = walk(distDir).sort();
const hash = createHash('sha1');
for (const f of all) {
  if (f === 'sw.js' || f === 'shell-manifest.json') continue;
  hash.update(f);
  hash.update(readFileSync(join(distDir, f)));
}
const buildId = hash.digest('hex').slice(0, 12);

const files = ['/', '/index.html', '/shell-manifest.json', ...all.filter((f) => /assets\//.test(f)).map((f) => '/' + f)];

const swPath = join(distDir, 'sw.js');
let sw = readFileSync(swPath, 'utf8');
if (!sw.includes('__SHELL_CACHE__')) throw new Error('sw.js 缺少壳缓存占位符');
sw = sw.replace('__SHELL_CACHE__', `garden-shell-${buildId}`).replace('__RUNTIME_CACHE__', `garden-runtime-${buildId}`);
writeFileSync(swPath, sw);

writeFileSync(
  join(distDir, 'shell-manifest.json'),
  JSON.stringify({ buildId, generatedAt: '2026-10-12', files }, null, 2),
);
console.log(`[发布版] buildId=${buildId} · 预缓存 ${files.length} 个文件`);
