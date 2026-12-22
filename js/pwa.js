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
})();

// ---- Android app updates --------------------------------------------------------------
// The portal inside the app updates by itself (see above), so most changes need nothing
// from the person. A new app file (APK) is only needed when the app shell changes: icon,
// splash screen, plugins. app-version.json names the newest app file and where to get it.
// The app shows its version and a "Check for update" entry in the menu and on the login
// screen, and announces a newer file once a day. The download opens in the phone's browser
// (the app opens links to other sites there); Android then offers to install it over the
// current app, keeping the login and data.
(function () {
  if (!inApp) return;
  const DAY = 24 * 60 * 60 * 1000;
  const digits = (v) => String(v || "").replace(/[^\d.]/g, "");
  const three = (v) => { const p = digits(v).split(".").filter(Boolean); while (p.length < 3) p.push("0"); return p.slice(0, 3).join("."); };
  const mine = three((navigator.userAgent.match(/UniversityLMSApp\/([\d.]+)/) || [])[1] || "1.0");
  const newer = (a, b) => { const x = a.split(".").map(Number); const y = b.split(".").map(Number); for (let i = 0; i < 3; i += 1) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
  const busy = () => !!window.__lmsBusy || !!window.__lmsDialogOpen;
  const remember = () => { try { localStorage.setItem("lmsApkNoticeAt", String(Date.now())); } catch { /* ignore */ } };
  const lastNotice = () => { try { return Number(localStorage.getItem("lmsApkNoticeAt") || 0); } catch { return 0; } };

  async function latestApp() {
    const r = await fetch("./app-version.json", { cache: "no-store" });
    if (!r.ok) throw new Error("version file not available");
    const a = (await r.json())?.android || {};
    const url = /^https:\/\/[^\s"'<>]+$/.test(String(a.url || "")) ? String(a.url) : "";
    const version = three(a.versionName);
    return { version, url, notes: String(a.notes || "").slice(0, 240), available: !!url && newer(version, mine) };
  }

  function say(text) {
    document.querySelector(".update-toast.app-update")?.remove();
    const box = document.createElement("div");
    box.className = "update-toast app-update";
    box.setAttribute("role", "status");
    const span = document.createElement("span");
    span.textContent = text;
    const ok = document.createElement("button");
    ok.type = "button"; ok.className = "u-later"; ok.textContent = "OK";
    ok.addEventListener("click", () => box.remove());
    box.append(span, ok);
    document.body.appendChild(box);
    setTimeout(() => box.remove(), 7000);
  }

  function markMenu(latest) {
    document.querySelectorAll("[data-app-update]").forEach((el) => {
      el.classList.toggle("has-update", !!latest?.available);
      const tag = el.querySelector(".app-ver");
      if (tag) tag.textContent = latest?.available ? `Update to ${latest.version}` : `Version ${mine}`;
    });
  }

  function updateDialog(latest) {
    if (document.getElementById("appUpdateDialog")) return;
    document.querySelector(".update-toast.app-update")?.remove();
    const wrap = document.createElement("div");
    wrap.className = "dialog-backdrop";
    wrap.id = "appUpdateDialog";
    wrap.innerHTML = `<div class="dialog-card" role="dialog" aria-modal="true" aria-labelledby="appUpdTitle">
      <h3 id="appUpdTitle">Update the app</h3>
      <div class="dialog-body">
        <p>Version <strong>${latest.version}</strong> is ready. This phone has version ${mine}.</p>
        <p class="app-upd-notes" hidden></p>
        <ol class="app-upd-steps">
          <li>Tap <strong>Download</strong>. Your browser opens and downloads the app file.</li>
          <li>Open the downloaded file and tap <strong>Update</strong>.</li>
        </ol>
        <p class="meta">Your login and your data stay as they are. If the phone asks, allow your browser to install apps.</p>
      </div>
      <div class="dialog-actions">
        <button type="button" class="ws-btn" data-upd="later">Later</button>
        <button type="button" class="ws-btn ws-btn-primary" data-upd="go">Download</button>
      </div>
    </div>`;
    if (latest.notes) { const n = wrap.querySelector(".app-upd-notes"); n.textContent = `What is new: ${latest.notes}`; n.hidden = false; }
    const close = () => { document.removeEventListener("keydown", onKey, true); wrap.remove(); window.__lmsDialogOpen = false; remember(); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap) return close();
      const which = e.target.closest("[data-upd]")?.dataset.upd;
      if (!which) return;
      close();
      if (which === "go") window.open(latest.url, "_blank");
    });
    document.addEventListener("keydown", onKey, true);
    window.__lmsDialogOpen = true;
    document.body.appendChild(wrap);
    wrap.querySelector('[data-upd="go"]').focus({ preventScroll: true });
  }

  async function check(manual) {
    // Never during a quiz: the download leaves the app, which the quiz counts as leaving the screen.
    if (busy()) { if (manual) say("Finish what you are doing first, then check again."); return; }
    let latest;
    try { latest = await latestApp(); } catch { if (manual) say("Could not check for an update. Check your internet connection."); return; }
    markMenu(latest);
    if (!latest.available) { if (manual) say(`This app is up to date (version ${mine}).`); return; }
    if (manual) return updateDialog(latest);
    if (Date.now() - lastNotice() < DAY || busy()) return;
    const box = document.createElement("div");
    box.className = "update-toast app-update";
    box.innerHTML = `<span>App version ${latest.version} is available.</span><button type="button" class="u-later">Later</button><button type="button" class="u-now">Update</button>`;
    box.querySelector(".u-later").addEventListener("click", () => { remember(); box.remove(); });
    box.querySelector(".u-now").addEventListener("click", () => { box.remove(); if (busy()) return say("Finish what you are doing first, then check again."); updateDialog(latest); });
    document.body.appendChild(box);
  }

  // Menu entry on the dashboards, a small line on the login screen.
  function addEntry() {
    const scroll = document.querySelector("#appSidebar .sidebar-scroll");
    if (scroll && !scroll.querySelector("[data-app-update]")) {
      const block = document.createElement("div");
      block.className = "sidebar-app";
      block.innerHTML = `<div class="sidebar-group">App</div>
        <button type="button" class="sidebar-app-btn" data-app-update><i class="bi bi-phone" aria-hidden="true"></i><span>App update</span><em class="app-ver">Version ${mine}</em></button>`;
      scroll.appendChild(block);
    }
    const card = document.querySelector(".app-auth .auth-card");
    if (card && !card.querySelector("[data-app-update]")) {
      const line = document.createElement("p");
      line.className = "auth-app-ver";
      line.setAttribute("data-app-update", "");
      line.innerHTML = `<span class="app-ver">Version ${mine}</span><button type="button" class="link-btn">Check for update</button>`;
      card.appendChild(line);
    }
    document.querySelectorAll("[data-app-update]").forEach((el) => {
      (el.matches("button") ? el : el.querySelector("button")).addEventListener("click", () => {
        document.body.classList.remove("sidebar-open");
        check(true);
      });
    });
  }

  addEntry();
  if (document.readyState === "complete") check(false); else window.addEventListener("load", () => check(false));
  // A phone that stays in the app for days still hears about a new app file.
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && Date.now() - lastNotice() >= DAY && !document.querySelector(".update-toast.app-update")) check(false); });
})();
