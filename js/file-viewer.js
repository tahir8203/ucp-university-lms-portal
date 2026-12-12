import { qs } from "./utils.js";
import { loadFilePayload } from "./fileStore.js";

// In the Android app a web "download" link does nothing, so the file is written to the
// app's storage and handed to Android's share sheet (open in a PDF/Word app, save to
// Files or Drive, send on WhatsApp...).
function nativePlugins() {
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  const { Filesystem, Share } = cap.Plugins || {};
  return Filesystem && Share ? { Filesystem, Share } : null;
}

async function openInApp(plugins, dataUrl, name) {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const safeName = String(name).replace(/[\\/:*?"<>|]+/g, "_") || "file";
  const written = await plugins.Filesystem.writeFile({ path: safeName, data: base64, directory: "CACHE" });
  await plugins.Share.share({ title: safeName, url: written.uri, dialogTitle: "Open or save file" });
}

async function boot() {
  const params = new URLSearchParams(window.location.search);
  const fileId = params.get("id");
  const requestedName = params.get("name");
  if (!fileId) throw new Error("Missing file id.");

  const { meta, dataUrl } = await loadFilePayload(fileId);
  const name = requestedName || meta.name || "download.bin";
  qs("#fileMsg").textContent = `Ready: ${name} (${Math.round((meta.size || 0) / 1024)} KB)`;
  const btn = qs("#downloadBtn");
  const plugins = nativePlugins();
  if (plugins) btn.textContent = "Open / Save File";
  btn.classList.remove("hidden");
  btn.addEventListener("click", async () => {
    if (plugins) {
      try {
        await openInApp(plugins, dataUrl, name);
      } catch (err) {
        if (!/cancel/i.test(String(err?.message || err))) qs("#fileMsg").textContent = `Could not open the file: ${err.message || err}`;
      }
      return;
    }
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = name;
    a.click();
  });
  const back = qs("#backBtn");
  if (back && history.length > 1) {
    back.classList.remove("hidden");
    back.addEventListener("click", () => history.back());
  }
}

boot().catch((err) => {
  qs("#fileMsg").textContent = err.message;
});
