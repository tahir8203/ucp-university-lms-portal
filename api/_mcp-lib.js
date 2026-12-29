// Shared helpers for the Claude connector (MCP server) — not a route: Vercel skips files starting with "_".
//
// Sign-in model (no service account needed):
// - The teacher signs in on /oauth/authorize with their normal portal email + password (Firebase client SDK in the page).
// - The page hands the Firebase *refresh token* to the server, which seals it (AES-256-GCM) into the OAuth
//   code / access token / refresh token it gives Claude. Claude never sees the Firebase token in clear.
// - On every MCP call the server unseals it, swaps it for a fresh Firebase ID token and talks to Firestore
//   through the REST API *as that teacher*, so the normal Firestore security rules still apply.

import crypto from "node:crypto";

export const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "quiz-lms-d8f96";
// Public web API key of the Firebase project (same value the portal ships in js/firebase.js).
export const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || "AIzaSyD5OUeGjmqJGOv-xW65aPM4YcFDTWgFxcQ";
// FIRESTORE_EMULATOR_HOST is only set on a developer's computer, for tests against a local database.
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ? `http://${process.env.FIRESTORE_EMULATOR_HOST}` : "https://firestore.googleapis.com";
const DOCUMENTS = `projects/${PROJECT_ID}/databases/(default)/documents`;
export const FIRESTORE = `${FIRESTORE_HOST}/v1/${DOCUMENTS}`;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- Sealed tokens ----------
function sealKey() {
  const secret = process.env.MCP_TOKEN_SECRET || process.env.ANTHROPIC_API_KEY || process.env.FIREBASE_SERVICE_ACCOUNT || "";
  if (!secret) throw new HttpError(500, "Server is missing a secret (set MCP_TOKEN_SECRET in Vercel).");
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(secret), Buffer.from("ucp-lms-mcp"), Buffer.from("seal-v1"), 32));
}

export function seal(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sealKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function unseal(token, kind) {
  try {
    const raw = Buffer.from(String(token || ""), "base64url");
    if (raw.length < 29) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", sealKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const obj = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8"));
    if (kind && obj.k !== kind) return null;
    if (obj.exp && Date.now() > obj.exp) return null;
    return obj;
  } catch {
    return null;
  }
}

// ---------- Firebase sign-in ----------
const idTokenCache = new Map(); // sha256(refreshToken) -> { idToken, uid, expires }

export async function idTokenFromRefresh(refreshToken) {
  const cacheKey = crypto.createHash("sha256").update(refreshToken).digest("hex");
  const hit = idTokenCache.get(cacheKey);
  if (hit && hit.expires > Date.now() + 60_000) return hit;
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_WEB_API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  if (!res.ok) throw new HttpError(401, "Your portal sign-in has expired. Reconnect the connector in Claude.");
  const json = await res.json();
  const entry = { idToken: json.id_token, uid: json.user_id, expires: Date.now() + Number(json.expires_in || 3600) * 1000 };
  idTokenCache.set(cacheKey, entry);
  if (idTokenCache.size > 200) idTokenCache.delete(idTokenCache.keys().next().value);
  return entry;
}

export async function staffProfile(idToken, uid) {
  const profile = await fsGet(idToken, `users/${encodeURIComponent(uid)}`);
  if (!profile || !["teacher", "admin"].includes(profile.role)) {
    throw new HttpError(403, "Only approved teacher or admin accounts can use the connector.");
  }
  return { uid, role: profile.role, name: profile.name || profile.displayName || profile.email || "", email: profile.email || "" };
}

// ---------- Firestore REST ----------
export function fromValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("mapValue" in v) return fromFields(v.mapValue.fields || {});
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromValue);
  if ("referenceValue" in v) return v.referenceValue;
  return null;
}

export function fromFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fromValue(v)]));
}

export function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } };
  if (typeof v === "object") {
    return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toValue(x)])) } };
  }
  return { stringValue: String(v) };
}

const toFields = (data) => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)]));
const idOf = (name) => String(name || "").split("/").pop();

async function fsFail(res, what) {
  let detail = "";
  try {
    detail = (await res.json())?.error?.message || "";
  } catch {}
  if (res.status === 403) return new HttpError(403, `${what}: permission denied by Firestore rules.`);
  if (res.status === 404) return new HttpError(404, `${what}: not found.`);
  return new HttpError(502, `${what} failed (${res.status}) ${detail}`.trim());
}

export async function fsGet(token, path) {
  const res = await fetch(`${FIRESTORE}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  // Rules deny reads of missing docs (they check resource.data), so 403 here means "not found or not yours".
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw await fsFail(res, `Reading ${path}`);
  return withMeta(await res.json());
}

// A document with its id. createTime and updateTime are set by Firestore itself, so nobody can fake them;
// they are not enumerable: spreading the document into a new one does not save them as fields.
function withMeta(json) {
  return Object.defineProperties({ id: idOf(json.name), ...fromFields(json.fields || {}) }, {
    createTime: { value: json.createTime }, updateTime: { value: json.updateTime },
  });
}

// where: [[field, value], ...] equality filters
export async function fsQuery(token, collectionId, where = [], { limit = 500 } = {}) {
  const filters = where.map(([field, value]) => ({
    fieldFilter: { field: { fieldPath: field }, op: Array.isArray(value) ? "IN" : "EQUAL", value: toValue(value) },
  }));
  const structuredQuery = { from: [{ collectionId }], limit };
  if (filters.length === 1) structuredQuery.where = filters[0];
  if (filters.length > 1) structuredQuery.where = { compositeFilter: { op: "AND", filters } };
  const res = await fetch(`${FIRESTORE}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res.ok) throw await fsFail(res, `Listing ${collectionId}`);
  const rows = await res.json();
  return rows.filter((r) => r.document).map((r) => withMeta(r.document));
}

// Several writes that all succeed or all fail. Each: { path, set } (whole document), { path, update } (only the
// given top-level fields of an existing document; ifUpdateTime: refuse when it changed since) or { path, delete: true }.
export async function fsCommit(token, writes) {
  const res = await fetch(`${FIRESTORE}:commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      writes: writes.map((w) => {
        const name = `${DOCUMENTS}/${w.path}`;
        if (w.delete) return { delete: name };
        if (w.set) return { update: { name, fields: toFields(w.set) } };
        return {
          update: { name, fields: toFields(w.update) },
          updateMask: { fieldPaths: Object.keys(w.update) },
          currentDocument: w.ifUpdateTime ? { updateTime: w.ifUpdateTime } : { exists: true },
        };
      }),
    }),
  });
  if (res.ok) return;
  const err = await fsFail(res, "Saving");
  err.conflict = res.status === 409 || res.status === 412 || (res.status === 400 && /precondition|does not match|base version/i.test(err.message));
  throw err;
}

export const newId = () => crypto.randomBytes(15).toString("base64url").replace(/[-_]/g, "x");

export async function fsCreate(token, collectionId, data) {
  const res = await fetch(`${FIRESTORE}/${collectionId}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: toFields(data) }),
  });
  if (!res.ok) throw await fsFail(res, `Creating in ${collectionId}`);
  return idOf((await res.json()).name);
}

// Full overwrite (or create) of a document with a known id.
export async function fsSet(token, path, data) {
  const res = await fetch(`${FIRESTORE}/${path}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: toFields(data) }),
  });
  if (!res.ok) throw await fsFail(res, `Saving ${path}`);
}

// Update only the given top-level fields of an existing document.
export async function fsUpdate(token, path, data) {
  const mask = Object.keys(data).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
  const res = await fetch(`${FIRESTORE}/${path}?${mask}&currentDocument.exists=true`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: toFields(data) }),
  });
  if (!res.ok) throw await fsFail(res, `Updating ${path}`);
}

export async function fsDelete(token, path) {
  const res = await fetch(`${FIRESTORE}/${path}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok && res.status !== 404) throw await fsFail(res, `Deleting ${path}`);
}

// ---------- HTTP helpers ----------
export function baseUrl(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0];
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
  return `${proto}://${host}`;
}

export function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version");
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
}

export async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== "") {
    if (typeof req.body === "string") return req.body;
    if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
    return req.body; // already parsed by Vercel
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}
