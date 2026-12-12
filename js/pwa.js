// Inside the Android app (Capacitor) the portal runs in an app shell: mark the page
// so CSS can hide web-only parts. The same pages and the same Firestore data are
// used on the web and in the app, so both stay in sync in real time.
const inApp = /UniversityLMSApp/.test(navigator.userAgent) || !!window.Capacitor?.isNativePlatform?.();
if (inApp) document.documentElement.classList.add("in-app");

if ("serviceWorker" in navigator && ["http:", "https:"].includes(window.location.protocol)) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).catch(() => {});
  });
}
