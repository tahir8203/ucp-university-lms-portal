// Inside the Android app (Capacitor) the portal runs in an app shell: mark the page
// so CSS can hide web-only parts. The same pages and the same Firestore data are
// used on the web and in the app, so both stay in sync in real time.
const inApp = /UniversityLMSApp/.test(navigator.userAgent) || !!window.Capacitor?.isNativePlatform?.();
if (inApp) document.documentElement.classList.add("in-app");

// ---- Updates -------------------------------------------------------------------------
// A new version of the portal is downloaded quietly in the background by the service
// worker while the person keeps working on the version they opened. It is applied:
//   - by itself the next time the app or site is opened, or on the login screen;
//   - at once only if the person taps "Update now" on the small notice.
// Nothing is ever applied or shown while a quiz is in progress.
(function () {
  if (!("serviceWorker" in navigator) || !["http:", "https:"].includes(window.location.protocol)) return;
  const onLoginPage = document.body.classList.contains("app-auth");
  let applyRequested = false;
  let noticeShown = false;

  const busy = () => !!window.__lmsBusy || !!window.__lmsDialogOpen;
  const dismissed = () => { try { return sessionStorage.getItem("lmsUpdateLater") === "1"; } catch { return false; } };
  const formTouched = () => [...document.querySelectorAll("input")].some((el) => el.type !== "hidden" && el.value);

  let currentReg = null;
  function apply(worker) {
    applyRequested = true;
    worker.postMessage({ type: "SKIP_WAITING" });
    // The browser can hold a new version back while the old one still has work open.
    // If the switch has not happened after a few seconds, drop the old copy and load fresh from the network.
    setTimeout(async () => {
      if (navigator.onLine === false || busy() || !currentReg) return;
      try {
        await currentReg.unregister();
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k.startsWith("university-lms-v")).map((k) => caches.delete(k)));
      } catch { /* ignore */ }
      window.location.reload();
    }, 4000);
  }

  function showNotice(worker) {
    if (noticeShown || dismissed()) return;
    if (busy()) { setTimeout(() => showNotice(worker), 60000); return; }
    noticeShown = true;
    const box = document.createElement("div");
    box.className = "update-toast";
    box.setAttribute("role", "status");
    box.innerHTML = '<span>A new version is ready. It will also install by itself next time you open the app.</span><button type="button" class="u-later">Later</button><button type="button" class="u-now">Update now</button>';
    box.querySelector(".u-later").addEventListener("click", () => {
      try { sessionStorage.setItem("lmsUpdateLater", "1"); } catch { /* ignore */ }
      box.remove();
    });
    box.querySelector(".u-now").addEventListener("click", () => {
      box.remove();
      if (busy()) return; // a quiz started meanwhile: leave it for the next launch
      apply(worker);
    });
    document.body.appendChild(box);
  }

  function onWaiting(reg) {
    const worker = reg.waiting;
    if (!worker || !navigator.serviceWorker.controller) return; // first install: nothing to update from
    if (onLoginPage && !formTouched()) return apply(worker);     // nobody is in the middle of anything
    showNotice(worker);
  }

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (applyRequested) window.location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).then((reg) => {
      currentReg = reg;
      if (reg.waiting) onWaiting(reg);
      reg.addEventListener("updatefound", () => {
        const incoming = reg.installing;
        incoming?.addEventListener("statechange", () => {
          if (incoming.state === "installed") onWaiting(reg);
        });
      });
      // Look for a new version now and then, and when the app comes back to the front.
      const check = () => { if (navigator.onLine !== false) reg.update().catch(() => {}); };
      setInterval(check, 30 * 60 * 1000);
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !busy()) check(); });
    }).catch(() => {});
  });

  // A newer Android app file (APK) is only announced when a download link has been published in app-version.json.
  if (inApp) {
    const mine = (navigator.userAgent.match(/UniversityLMSApp\/([\d.]+)/) || [])[1] || "1.0";
    const newer = (a, b) => { const x = a.split(".").map(Number); const y = b.split(".").map(Number); for (let i = 0; i < 3; i += 1) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
    window.addEventListener("load", () => {
      fetch("./app-version.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((info) => {
        const latest = info?.android;
        if (!latest?.url || !/^https:\/\//.test(latest.url) || !newer(String(latest.versionName || "0"), mine)) return;
        let last = 0;
        try { last = Number(localStorage.getItem("lmsApkNoticeAt") || 0); } catch { /* ignore */ }
        if (Date.now() - last < 24 * 60 * 60 * 1000 || busy()) return;
        const box = document.createElement("div");
        box.className = "update-toast";
        box.innerHTML = `<span>App version ${String(latest.versionName).replace(/[^\d.]/g, "")} is available.</span><button type="button" class="u-later">Later</button><button type="button" class="u-now">Download</button>`;
        const later = () => { try { localStorage.setItem("lmsApkNoticeAt", String(Date.now())); } catch { /* ignore */ } box.remove(); };
        box.querySelector(".u-later").addEventListener("click", later);
        box.querySelector(".u-now").addEventListener("click", () => { later(); window.open(latest.url, "_blank"); });
        document.body.appendChild(box);
      }).catch(() => {});
    });
  }
})();
