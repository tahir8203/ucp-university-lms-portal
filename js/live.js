// Real-time sync between the web portals and the mobile app.
// Every screen reads the same Firestore database; these listeners tell a screen
// when another device (portal, phone, another user) changed something it shows,
// so it can redraw without a manual refresh.
import { onSnapshot } from "./firebase.js";

const MIN_GAP_MS = 4000; // batch bursts (e.g. many students submitting) into one redraw

function userIsEditing() {
  const el = document.activeElement;
  if (!el) return false;
  if (el.isContentEditable) return true;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) && el.type !== "button" && el.type !== "submit";
}

/**
 * Watch a set of named queries. When any of them changes on the server,
 * `onChange(changedNames)` runs, at most once every few seconds.
 * The first snapshot of each query (the initial load) and this device's own
 * pending writes are ignored, because the page already shows those.
 *
 * options.paused(): return true to hold the redraw (e.g. while a student is
 * taking a quiz); it runs once the pause ends.
 */
export function watchLive(queries, onChange, { paused = () => false } = {}) {
  const pending = new Set();
  let timer = null;
  let lastRun = 0;
  let running = false;

  const flush = async () => {
    timer = null;
    if (!pending.size) return;
    if (running || paused() || userIsEditing() || document.hidden) {
      timer = setTimeout(flush, 3000);
      return;
    }
    const names = [...pending];
    pending.clear();
    running = true;
    lastRun = Date.now();
    try {
      await onChange(names);
      setLiveStatus("live");
    } catch (err) {
      console.warn("Live refresh failed", err);
    } finally {
      running = false;
    }
  };

  const schedule = (name) => {
    pending.add(name);
    if (timer) return;
    const wait = Math.max(600, MIN_GAP_MS - (Date.now() - lastRun));
    timer = setTimeout(flush, wait);
  };

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && pending.size && !timer) timer = setTimeout(flush, 500);
  });

  const unsubs = Object.entries(queries).map(([name, q]) => {
    let first = true;
    return onSnapshot(q, (snap) => {
      if (first) { first = false; setLiveStatus("live"); return; }
      if (snap.metadata.hasPendingWrites) return; // our own write; the page already refreshed for it
      if (!snap.docChanges().length) return;
      schedule(name);
    }, (err) => {
      console.warn(`Live listener "${name}" stopped:`, err.code || err.message);
      setLiveStatus("off");
    });
  });

  return () => unsubs.forEach((u) => u());
}

// Small "Live" badge in the top bar so users can see the page is syncing.
function setLiveStatus(mode) {
  const bar = document.querySelector(".topbar-user");
  if (!bar) return;
  let badge = document.getElementById("liveBadge");
  if (!badge) {
    badge = document.createElement("span");
    badge.id = "liveBadge";
    badge.className = "live-badge";
    bar.prepend(badge);
  }
  badge.dataset.mode = mode;
  badge.title = mode === "live" ? "Real-time sync is on: changes from other devices appear automatically." : "Real-time sync paused. Reload the page to reconnect.";
  badge.innerHTML = `<span class="live-dot" aria-hidden="true"></span>${mode === "live" ? "Live" : "Offline"}`;
}
