// Admin-only: set a new sign-in password for a teacher (or another staff) account.
//
// POST /api/staff-password   { "uid": "<target uid>", "password": "<optional, 8+ chars>" }
// Authorization: Bearer <Firebase ID token of an admin>
//
// Firebase only lets a server with the project's service account change someone else's password,
// so this needs FIREBASE_SERVICE_ACCOUNT in the Vercel project settings (the same variable api/grade.js uses).
// Returns { ok, password } — the password is shown once to the admin and never stored.

import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify, SignJWT, importPKCS8 } from "jose";
import { fsGet } from "./_mcp-lib.js";

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "quiz-lms-d8f96";
const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

function serviceAccount() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
    return sa.client_email && sa.private_key ? sa : null;
  } catch {
    return null;
  }
}

async function googleToken(sa) {
  const key = await importPKCS8(sa.private_key, "RS256");
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({
    scope: "https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform",
  })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(sa.client_email)
    .setSubject(sa.client_email)
    .setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!res.ok) throw new Error("The server could not sign in to Firebase with FIREBASE_SERVICE_ACCOUNT.");
  return (await res.json()).access_token;
}

function newPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(crypto.randomBytes(10), (b) => chars[b % chars.length]).join("");
}

async function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export default async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "Use POST." });
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  let callerUid;
  try {
    const { payload } = await jwtVerify(token, GOOGLE_JWKS, {
      issuer: `https://securetoken.google.com/${PROJECT_ID}`,
      audience: PROJECT_ID,
    });
    callerUid = payload.sub;
  } catch {
    return send(res, 401, { error: "Sign in again and retry." });
  }
  try {
    const caller = await fsGet(token, `users/${encodeURIComponent(callerUid)}`);
    if (caller?.role !== "admin") return send(res, 403, { error: "Only admins can set staff passwords." });

    const body = await readJson(req);
    const uid = String(body.uid || "").trim();
    if (!uid) return send(res, 400, { error: "Missing uid." });
    const target = await fsGet(token, `users/${encodeURIComponent(uid)}`);
    if (!target || !["teacher", "pending_teacher", "rejected_teacher", "admin"].includes(target.role)) {
      return send(res, 404, { error: "Staff account not found." });
    }
    const password = String(body.password || "").trim() || newPassword();
    if (password.length < 8) return send(res, 400, { error: "Password must be at least 8 characters." });

    const sa = serviceAccount();
    if (!sa) {
      return send(res, 503, {
        error: "Not set up yet: add FIREBASE_SERVICE_ACCOUNT (Firebase service account JSON) in Vercel → Project → Settings → Environment Variables, then redeploy.",
      });
    }
    const access = await googleToken(sa);
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:update`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ localId: uid, password }),
    });
    if (!r.ok) {
      const detail = (await r.json().catch(() => ({})))?.error?.message || r.status;
      return send(res, 502, { error: `Firebase refused the change (${detail}).` });
    }
    return send(res, 200, { ok: true, uid, email: target.email || "", name: target.name || "", password });
  } catch (err) {
    return send(res, 500, { error: err.message || "Unexpected error." });
  }
}
