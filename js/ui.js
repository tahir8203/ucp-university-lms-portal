// Small in-page messages and dialogs, so pages do not need the browser's blocking
// alert()/confirm() boxes (those also steal window focus, which matters during a quiz).
import { escapeHtml } from "./utils.js";

function host() {
  let el = document.getElementById("toastHost");
  if (!el) {
    el = document.createElement("div");
    el.id = "toastHost";
    el.className = "toast-host";
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
  }
  return el;
}

function guessTone(text) {
  if (/^\s*(✓|✅)/.test(text) || /\b(saved|success|successfully|complete|done|published|updated)\b/i.test(text)) return "ok";
  if (/\b(fail|failed|error|could not|cannot|can't|invalid|not found|denied|not authorized|blocked|limit reached|missing)\b/i.test(text)) return "bad";
  return "info";
}

/** Non-blocking message. Use in place of alert(). Returns nothing, so `return notify(...)` still works. */
export function notify(message, tone = "") {
  const text = String(message ?? "").replace(/^\s*(✓|✅)\s*/, "");
  if (!text) return;
  const kind = tone || guessTone(String(message ?? ""));
  const icon = kind === "ok" ? "bi-check-circle-fill" : kind === "bad" ? "bi-exclamation-octagon-fill" : "bi-info-circle-fill";
  const el = document.createElement("div");
  el.className = `toast-msg tone-${kind}`;
  el.setAttribute("role", kind === "bad" ? "alert" : "status");
  el.innerHTML = `<i class="bi ${icon}" aria-hidden="true"></i><span>${escapeHtml(text)}</span><button type="button" class="toast-close" aria-label="Dismiss">&times;</button>`;
  const close = () => { el.classList.add("is-leaving"); setTimeout(() => el.remove(), 220); };
  el.querySelector(".toast-close").addEventListener("click", close);
  const box = host();
  while (box.children.length >= 4) box.firstElementChild.remove();
  box.appendChild(el);
  setTimeout(close, kind === "bad" ? 9000 : 5000);
}

/** In-page yes/no dialog. Resolves true (confirmed) or false. Does not take focus away from the page. */
export function confirmDialog({ title = "Are you sure?", body = "", okText = "Confirm", cancelText = "Cancel", tone = "primary" } = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.className = "dialog-backdrop";
    wrap.innerHTML = `<div class="dialog-card" role="dialog" aria-modal="true" aria-labelledby="dlgTitle">
      <h3 id="dlgTitle">${escapeHtml(title)}</h3>
      <div class="dialog-body">${body}</div>
      <div class="dialog-actions">
        <button type="button" class="ws-btn" data-dlg="cancel">${escapeHtml(cancelText)}</button>
        <button type="button" class="ws-btn ${tone === "danger" ? "ws-btn-danger-solid" : "ws-btn-primary"}" data-dlg="ok">${escapeHtml(okText)}</button>
      </div>
    </div>`;
    const done = (value) => {
      document.removeEventListener("keydown", onKey, true);
      wrap.remove();
      window.__lmsDialogOpen = false;
      resolve(value);
    };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(false); } };
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap) return done(false);
      const which = e.target.closest("[data-dlg]")?.dataset.dlg;
      if (which) done(which === "ok");
    });
    document.addEventListener("keydown", onKey, true);
    window.__lmsDialogOpen = true;
    document.body.appendChild(wrap);
    wrap.querySelector('[data-dlg="ok"]').focus({ preventScroll: true });
  });
}

// A failed save (network drop, permission) inside a click handler used to fail silently.
// Show it instead, once per message burst.
let lastShown = "";
window.addEventListener("unhandledrejection", (event) => {
  const err = event.reason;
  const code = String(err?.code || "");
  let text = err?.message || String(err || "");
  if (!text || /Student session missing|Not authorized/.test(text)) return;
  if (code.includes("permission-denied")) text = "You do not have permission for that action.";
  else if (code.includes("unavailable") || /network|offline|Failed to fetch/i.test(text)) text = "Network problem. Check your internet connection and try again.";
  if (text === lastShown) return;
  lastShown = text;
  setTimeout(() => { lastShown = ""; }, 4000);
  notify(text, "bad");
});
