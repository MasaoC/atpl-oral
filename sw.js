// オフラインで使うためのサービスワーカー（GitHub Pages 版だけで登録する）。
// tools/build.py がビルド番号とファイル一覧を埋める。ビルドのたびに sw.js が変わり、新しいキャッシュに入れ替わる
const CACHE = 'atpl-006e45390eee';
const FILES = ["./", "index.html", "style.css", "manifest.webmanifest", "js/crypto.js", "js/fsrs.js", "js/github.js", "js/main.js", "js/scheduler.js", "js/speech.js", "js/store.js", "js/updates.js", "icons/apple-touch-icon.png", "icons/icon-192.png", "icons/icon-512.png", "data.enc", "images/gattai_01.jpg.enc", "images/gattai_02.jpg.enc", "images/gattai_03.jpg.enc", "images/gattai_04.jpg.enc", "images/gattai_05.jpg.enc", "images/gattai_06.jpg.enc", "images/gattai_07.jpg.enc", "images/gattai_08.jpg.enc", "images/gattai_09.png.enc", "images/gattai_10.jpg.enc", "images/gattai_11.jpg.enc", "images/gattai_12.jpg.enc", "images/gattai_13.jpg.enc", "images/gattai_14.jpg.enc", "images/gattai_15.jpg.enc", "images/gattai_16.jpg.enc", "images/gattai_17.jpg.enc", "images/gattai_18.png.enc", "images/gattai_19.jpg.enc", "images/gattai_20.png.enc", "images/gattai_21.png.enc", "images/gattai_22.jpg.enc", "images/gattai_23.jpg.enc", "images/gattai_24.jpg.enc", "images/gattai_25.png.enc", "images/gattai_26.jpg.enc", "images/gattai_27.jpg.enc", "images/gattai_28.jpg.enc", "images/gattai_29.jpg.enc", "images/gattai_30.jpg.enc", "images/gattai_31.png.enc", "images/gattai_32.png.enc", "images/gattai_33.png.enc", "images/gattai_34.jpg.enc", "images/gattai_35.jpg.enc", "images/gattai_36.jpg.enc", "images/gattai_37.png.enc", "images/gattai_38.png.enc", "images/gattai_39.png.enc", "images/gattai_40.png.enc"];

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('atpl-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// 画像はキャッシュ優先。それ以外（画面・問題データ）は通信できれば最新を取り、できなければキャッシュ
self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/images/')) {
    ev.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
    return;
  }
  ev.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await Promise.race([
        fetch(req),
        new Promise((_, ng) => setTimeout(() => ng(new Error('timeout')), 5000)),
      ]);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch (e) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      throw e;
    }
  })());
});
