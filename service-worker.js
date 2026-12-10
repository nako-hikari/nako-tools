
const CACHE = 'nako-tools-v1';
const TIMEOUT_MS = 5000;

const CORE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.png',
  '/css/nako.css',
];

const ASSET_STRING = /["'`]([^"'`\s<>(){}$]+\.(?:png|jpe?g|gif|webp|svg|ico|css|m?js|json|wasm|woff2?|ttf|otf|mp3|wav|ogg|mp4|webm)(?:\?[^"'`\s<>{}$]*)?)["'`]/gi;

function findAssets(text, baseUrl, type) {
  const found = [];
  const add = (ref) => {
    if (!ref || /^(data:|blob:|#)/i.test(ref) || ref.includes('${')) return;
    try {
      const url = new URL(ref.replace(/&amp;/g, '&'), baseUrl);
      if (url.protocol.startsWith('http')) found.push(url.href);
    } catch (e) {}
  };
  const each = (regex) => {
    for (const m of text.matchAll(regex)) add(m[1]);
  };

  if (type.includes('html')) {
    for (const [tag] of text.matchAll(/<link\b[^>]*>/gi)) {
      if (/rel=["']?(preconnect|dns-prefetch)/i.test(tag)) continue;
      const href = tag.match(/href=["']([^"']+)["']/i);
      if (href) add(href[1]);
    }
    each(/<(?:script|img|audio|video|source)\b[^>]*?\ssrc=["']([^"']+)["']/gi);
  }
  if (type.includes('html') || type.includes('css')) {
    each(/url\(\s*["']?([^"')]+?)["']?\s*\)/gi);
    each(/@import\s+["']([^"']+)["']/gi);
  }
  if (type.includes('html') || type.includes('javascript')) {
    each(ASSET_STRING);
    each(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']((?:https?:|\.{0,2}\/)[^"']+)["']/g);
  }
  return found;
}

async function save(cache, url, seen) {
  if (seen.has(url)) return;
  seen.add(url);

  try {
    const sameOrigin = new URL(url).origin === self.location.origin;
    let res = sameOrigin ? null : await cache.match(url, { ignoreVary: true });

    if (!res) {
      try {
        res = await fetch(url, sameOrigin ? { cache: 'no-cache' } : {});
      } catch (e) {
        if (sameOrigin) return;
        res = await fetch(url, { mode: 'no-cors' });
      }
      if (!res.ok && res.type !== 'opaque') return;
      await cache.put(url, res.clone());
    }

    const type = res.headers.get('content-type') || '';
    if (/html|css|javascript/.test(type)) {
      const assets = findAssets(await res.text(), res.url || url, type);
      await Promise.all(assets.map((a) => save(cache, a, seen)));
    }
  } catch (e) {}
}

function listToolFiles(nodes) {
  return nodes.flatMap((n) =>
    n.type === 'tool'
      ? [n.path, n.icon].filter(Boolean)
      : listToolFiles(n.children || [])
  );
}

let syncing = null;

function syncAll() {
  if (syncing) return syncing;

  syncing = (async () => {
    const cache = await caches.open(CACHE);
    const paths = [...CORE];

    try {
      const res = await fetch('/api/tools', { cache: 'no-store' });
      if (res.ok) {
        await cache.put(new URL('/api/tools', self.location.origin).href, res.clone());
        paths.push(...listToolFiles((await res.json()).tools || []));
      }
    } catch (e) {}

    const seen = new Set();
    await Promise.all(
      paths.map((p) => save(cache, new URL(p, self.location.origin).href, seen))
    );
  })().finally(() => { syncing = null; });

  return syncing;
}

async function fromCache(request) {
  const cache = await caches.open(CACHE);
  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;
  const options = { ignoreVary: true, ignoreSearch: sameOrigin };

  let res = await cache.match(request, options);
  if (!res && sameOrigin && request.mode === 'navigate') {
    const path = url.pathname.replace(/\/$/, '');
    res = await cache.match(path + '/index.html', options);
  }
  if (res && res.redirected) {
    res = new Response(res.body, { status: res.status, headers: res.headers });
  }
  return res;
}

async function networkFirst(event) {
  const { request } = event;

  const network = fetch(request).then(async (res) => {
    if (res.status === 200 || res.type === 'opaque') {
      const copy = res.clone();
      const cache = await caches.open(CACHE);
      const old = await cache.match(request, { ignoreVary: true });
      if (copy.type !== 'opaque' || !old || old.type === 'opaque') {
        await cache.put(request, copy).catch(() => {});
      }
    }
    return res;
  });
  event.waitUntil(network.catch(() => {}));

  const slow = new Promise((resolve) => setTimeout(resolve, TIMEOUT_MS));

  try {
    const res = await Promise.race([network, slow]);
    if (res && res.status < 500) return res;
  } catch (e) {}

  return (await fromCache(request)) || network;
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(syncAll());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith('http')) return;
  if (request.headers.has('range')) return;

  event.respondWith(networkFirst(event));

  if (new URL(request.url).pathname === '/api/tools') {
    event.waitUntil(syncAll());
  }
});
