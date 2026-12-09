/* 园务台离线壳：预缓存应用壳，冷开（断网 + 全新浏览器进程）时仅凭本地缓存启动。
 * 注意：本文件按 public/ 原样发布，不经打包器处理；PUBLISH_ID 由 scripts/stamp-sw.mjs 在不改源码的前提下写入构建产物。
 */
const SHELL_CACHE = '__SHELL_CACHE__';
const RUNTIME_CACHE = '__RUNTIME_CACHE__';

function manifestUrl() {
  return new URL('/shell-manifest.json', self.location.origin).href;
}

async function precache() {
  // 构建产物清单由 scripts/stamp-sw.mjs 写入；取不到清单时回退到入口页。
  let files = ['/', '/index.html'];
  let manifestLoaded = false;
  try {
    const res = await fetch(manifestUrl(), { cache: 'no-store' });
    if (res.ok) {
      const manifest = await res.json();
      if (manifest && Array.isArray(manifest.files)) {
        files = manifest.files;
        manifestLoaded = true;
      }
    }
  } catch {
    /* 取清单失败时用回退清单 */
  }
  if (!manifestLoaded) throw new Error('壳清单不可用，不替换旧壳');
  const cache = await caches.open(SHELL_CACHE);
  let ok = 0;
  await Promise.all(
    files.map(async (f) => {
      try {
        const req = new Request(new URL(f, self.location.origin).href, { cache: 'reload' });
        const res = await fetch(req);
        if (res.ok) {
          await cache.put(req, res);
          ok++;
        }
      } catch {
        /* 单个失败不阻塞其余 */
      }
    }),
  );
  // 关键壳文件（入口与脚本）必须全部到位，否则安装失败，旧壳继续生效，绝不出现「新壳无旧缓存」。
  const essential = files.filter((f) => f === '/' || f === '/index.html' || /^\/assets\/.*\.js$/.test(f) || /^\/assets\/.*\.css$/.test(f));
  const cached = await cache.keys();
  for (const f of essential) {
    const hit = cached.some((req) => new URL(req.url).pathname === f);
    if (!hit) throw new Error(`壳文件缺失：${f}`);
  }
  if (ok === 0) throw new Error('壳缓存为空');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precache().then(() => {
      // 安装即接管，确保首次会话即可判定「可以断网」
      return self.skipWaiting();
    }),
  );
});

self.addEventListener('activate', (event) => {
  // 先确认新壳已完整落盘，再清旧壳：避免激活却无可用壳文件。
  event.waitUntil(
    (async () => {
      const current = await caches.open(SHELL_CACHE);
      const keys = await current.keys();
      const hasEntry = keys.some((req) => /\/index\.html$|\/$/.test(new URL(req.url).pathname));
      if (!hasEntry) return; // 新壳不完整：保留旧壳
      const all = await caches.keys();
      await Promise.all(
        all
          .filter((k) => (k.startsWith('garden-shell-') || k.startsWith('garden-runtime-')) && k !== SHELL_CACHE && k !== RUNTIME_CACHE)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (!event.data) return;
  const port = event.ports?.[0];
  if (event.data.type === 'VERSION') {
    const reply = { buildId: (SHELL_CACHE.match(/garden-shell-([a-f0-9]+)/) ?? [])[1] ?? '' };
    if (port) port.postMessage(reply);
    else event.source?.postMessage(reply);
  }
});



self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 迟到记录同步：在线时必须取服务器最新，不进缓存。
  if (url.pathname === '/late-records.json') {
    event.respondWith(fetch(req));
    return;
  }

  // 导航请求：壳优先，断网冷开直接命中缓存。
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const shell = await caches.open(SHELL_CACHE);
        const cached = (await shell.match('/index.html')) || (await shell.match('/'));
        if (cached) return cached;
        try {
          return await fetch(req);
        } catch {
          return (await cacheFirst(req)) ?? Response.error();
        }
      })(),
    );
    return;
  }

  // 静态资源：缓存优先，在线回填。
  event.respondWith(cacheFirst(req, true));
});

async function cacheFirst(req, shouldFill = false) {
  const cached = await caches.match(req, { ignoreSearch: false });
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (shouldFill && res.ok && new URL(req.url).origin === self.location.origin) {
      const runtime = await caches.open(RUNTIME_CACHE);
      await runtime.put(req, res.clone());
    }
    return res;
  } catch {
    return cached ?? Response.error();
  }
}
