// Service worker: keeps a full copy of the portal on the device so pages open at once,
// and downloads a new version in the background without interrupting anyone.
// A new version waits until the app is reopened (or the person chooses "Update now").
const VERSION = "v26-20261229-2";
const CACHE_NAME = `university-lms-${VERSION}`;
const CDN_CACHE = "university-lms-cdn-v1";
const APP_SHELL = [
  "./",
  "./index.html",
  "./admin.html",
  "./teacher.html",
  "./student.html",
  "./certificate.html",
  "./file.html",
  "./app.webmanifest",
  "./css/styles.css",
  "./css/theme.css?v=20261229-2",
  "./css/modern.css?v=20261229-2",
  "./js/firebase.js",
  "./js/auth.js",
  "./js/constants.js",
  "./js/utils.js",
  "./js/ui.js",
  "./js/quiz-key.js",
  "./js/quiz-review.js",
  "./js/quiz-time.js",
  "./js/no-paste.js",
  "./js/index.js?v=20261229-2",
  "./js/login-ui.js?v=20261229-2",
  "./js/admin.js?v=20261229-2",
  "./js/admin-content.js",
  "./js/live.js",
  "./js/teacher.js?v=20261229-2",
  "./js/student.js?v=20261229-2",
  "./js/certificate.js",
  "./js/fileStore.js",
  "./js/file-viewer.js?v=20261229-2",
  "./js/pwa.js?v=20261229-2",
  "./js/shell.js?v=20261229-2",
  "./assets/icon-192.png",
  "./assets/ucp-logo.png",
  "./assets/founder.jpg"
];
const CDN_HOSTS = ["cdn.jsdelivr.net", "fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", (event) => {
  // Download everything fresh. No skipWaiting here: people keep the version they are using.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: "reload" }))))
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME && key !== CDN_CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

async function fromCacheFirst(request, cacheName, { ignoreSearch = false } = {}) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request, { ignoreSearch });
  if (cached) return cached;
  const response = await fetch(request);
  if (response && (response.ok || response.type === "opaque")) cache.put(request, response.clone()).catch(() => {});
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith("/api/") || url.pathname.endsWith("/sw.js") || url.pathname.endsWith("/app-version.json")) return; // always live
    const isPage = request.mode === "navigate";
    event.respondWith(
      fromCacheFirst(request, CACHE_NAME, { ignoreSearch: isPage })
        .catch(() => (isPage ? caches.match("./index.html") : Response.error()))
    );
    return;
  }

  // Fonts, Bootstrap and the Firebase library never change at a given address: keep them on the device.
  if (CDN_HOSTS.includes(url.hostname) || (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/"))) {
    event.respondWith(fromCacheFirst(request, CDN_CACHE).catch(() => fetch(request)));
  }
});
