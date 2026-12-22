// OAuth 2.1 endpoints for the Claude connector (see api/mcp.js). Routed through vercel.json:
//   /.well-known/oauth-protected-resource      -> ?route=prm
//   /.well-known/oauth-authorization-server    -> ?route=as
//   /oauth/register                            -> ?route=register   (dynamic client registration)
//   /oauth/authorize                           -> ?route=authorize  (GET: sign-in page, POST: issue code)
//   /oauth/token                               -> ?route=token
// Everything is stateless: clients, codes and tokens are sealed with the server secret (api/_mcp-lib.js).

import crypto from "node:crypto";
import { HttpError, seal, unseal, idTokenFromRefresh, staffProfile, baseUrl, cors, readBody, FIREBASE_WEB_API_KEY, PROJECT_ID } from "./_mcp-lib.js";

const ACCESS_TTL_S = 7 * 24 * 3600;
const CODE_TTL_MS = 5 * 60 * 1000;

function allowedRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:" && ["claude.ai", "claude.com"].includes(u.hostname) && u.pathname === "/api/mcp/auth_callback") return true;
    if (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)) return true; // Claude Code / desktop loopback
    return false;
  } catch {
    return false;
  }
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

function parseForm(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw || "");
  if (text.trim().startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

function clientFrom(clientId) {
  const c = unseal(clientId, "client");
  return c && Array.isArray(c.ru) ? c : null;
}

function issueTokens(rt, uid) {
  return {
    access_token: seal({ k: "access", rt, uid, exp: Date.now() + ACCESS_TTL_S * 1000 }),
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: seal({ k: "refresh", rt, uid }),
    scope: "lms",
  };
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function page(title, inner, script = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#eef3f9;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#13233a;padding:16px}
.card{width:100%;max-width:400px;background:#fff;border-radius:16px;box-shadow:0 10px 30px rgba(13,94,168,.15);padding:28px}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:6px}.brand img{width:40px;height:40px;border-radius:10px}
h1{font-size:1.25rem;margin:0}p{color:#4a5b72;line-height:1.45;font-size:.95rem}
label{display:block;font-weight:600;font-size:.9rem;margin:14px 0 6px}input{width:100%;padding:12px;border:1px solid #c9d5e3;border-radius:10px;font-size:1rem}
button{width:100%;margin-top:18px;padding:13px;border:0;border-radius:10px;background:#0d5ea8;color:#fff;font-size:1rem;font-weight:600;cursor:pointer}button:disabled{opacity:.6}
.msg{margin-top:12px;font-size:.9rem;color:#b3261e;min-height:1.2em}.ok{color:#1d7a3a}.small{font-size:.8rem;color:#6b7c93;margin-top:16px}
</style></head><body><main class="card">${inner}</main>${script}</body></html>`;
}

function errorPage(res, message) {
  res.statusCode = 400;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(page("Connector error", `<h1>Can't connect</h1><p>${esc(message)}</p>`));
}

function authorizePage(res, params) {
  const data = JSON.stringify(params).replace(/</g, "\\u003c");
  const inner = `
<div class="brand"><img src="/assets/icon-192.png" alt="" onerror="this.remove()"><h1>University LMS</h1></div>
<p>Sign in with your <strong>teacher or admin</strong> portal account to let Claude manage your classes, quizzes and assignments.</p>
<form id="f" autocomplete="on">
  <label for="email">Email</label><input id="email" type="email" autocomplete="username" required>
  <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" required>
  <button id="go" type="submit">Sign in and allow Claude</button>
  <div class="msg" id="msg" role="status"></div>
</form>
<p class="small">Claude will act as you, with the same permissions you have in the portal. You can disconnect it any time in Claude's connector settings; changing your portal password also cuts it off.</p>`;
  const script = `<script type="module">
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-app.js";
import { getAuth, signInWithEmailAndPassword, setPersistence, inMemoryPersistence, signOut } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-auth.js";
const params = ${data};
const app = initializeApp({ apiKey: params.apiKey, authDomain: params.projectId + ".firebaseapp.com", projectId: params.projectId });
const auth = getAuth(app);
const msg = document.getElementById("msg"), btn = document.getElementById("go");
document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault(); btn.disabled = true; msg.className = "msg"; msg.textContent = "Signing in...";
  try {
    await setPersistence(auth, inMemoryPersistence);
    const cred = await signInWithEmailAndPassword(auth, document.getElementById("email").value.trim(), document.getElementById("password").value);
    const res = await fetch(location.pathname, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...params.oauth, refresh_token: cred.user.refreshToken }) });
    const out = await res.json();
    await signOut(auth).catch(() => {});
    if (!res.ok) throw new Error(out.error_description || out.error || "Sign-in refused.");
    msg.className = "msg ok"; msg.textContent = "Connected. Returning to Claude...";
    location.href = out.redirect;
  } catch (err) {
    btn.disabled = false;
    const code = String(err.code || "");
    msg.textContent = /invalid-credential|wrong-password|user-not-found|invalid-email/.test(code) ? "Wrong email or password." : (err.message || "Sign-in failed.");
  }
});
</script>`;
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.end(page("Connect Claude to University LMS", inner, script));
}

function checkAuthorizeParams(p) {
  if (p.response_type !== "code") return "Unsupported response_type (expected code).";
  const client = clientFrom(p.client_id);
  if (!client) return "Unknown client. Remove the connector in Claude and add it again.";
  if (!p.redirect_uri || !client.ru.includes(p.redirect_uri) || !allowedRedirect(p.redirect_uri)) return "This redirect address is not allowed.";
  if (!p.code_challenge || (p.code_challenge_method && p.code_challenge_method !== "S256")) return "PKCE (S256) is required.";
  return "";
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  const base = baseUrl(req);
  const route = String(req.query?.route || new URL(req.url, base).searchParams.get("route") || "");
  try {
    if (route === "prm") {
      return sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ["header"],
        scopes_supported: ["lms"],
        resource_name: "University LMS",
      });
    }
    if (route === "as") {
      return sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ["lms"],
      });
    }
    if (route === "register") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
      const body = parseForm(await readBody(req));
      const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
      if (!uris.length || !uris.every(allowedRedirect)) {
        return sendJson(res, 400, { error: "invalid_redirect_uri", error_description: "Only Claude callback addresses are allowed." });
      }
      return sendJson(res, 201, {
        client_id: seal({ k: "client", ru: uris, n: String(body.client_name || "").slice(0, 80) }),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: body.client_name || "Claude",
        redirect_uris: uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    }
    if (route === "authorize") {
      if (req.method === "GET") {
        const q = Object.fromEntries(new URL(req.url, base).searchParams);
        const problem = checkAuthorizeParams(q);
        if (problem) return errorPage(res, problem);
        return authorizePage(res, {
          apiKey: FIREBASE_WEB_API_KEY,
          projectId: PROJECT_ID,
          oauth: {
            client_id: q.client_id,
            redirect_uri: q.redirect_uri,
            state: q.state || "",
            code_challenge: q.code_challenge,
          },
        });
      }
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
      const body = parseForm(await readBody(req));
      const problem = checkAuthorizeParams({ ...body, response_type: "code" });
      if (problem) return sendJson(res, 400, { error: "invalid_request", error_description: problem });
      if (!body.refresh_token) return sendJson(res, 400, { error: "invalid_request", error_description: "Missing sign-in." });
      const { idToken, uid } = await idTokenFromRefresh(String(body.refresh_token));
      await staffProfile(idToken, uid);
      const code = seal({ k: "code", rt: String(body.refresh_token), uid, cc: body.code_challenge, ru: body.redirect_uri, exp: Date.now() + CODE_TTL_MS });
      const target = new URL(body.redirect_uri);
      target.searchParams.set("code", code);
      if (body.state) target.searchParams.set("state", body.state);
      return sendJson(res, 200, { redirect: target.toString() });
    }
    if (route === "token") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
      const body = parseForm(await readBody(req));
      if (body.grant_type === "authorization_code") {
        const code = unseal(body.code, "code");
        if (!code) return sendJson(res, 400, { error: "invalid_grant", error_description: "Code is invalid or expired." });
        if (body.redirect_uri && body.redirect_uri !== code.ru) return sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch." });
        const verifier = String(body.code_verifier || "");
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (!verifier || challenge !== code.cc) return sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE check failed." });
        return sendJson(res, 200, issueTokens(code.rt, code.uid));
      }
      if (body.grant_type === "refresh_token") {
        const r = unseal(body.refresh_token, "refresh");
        if (!r) return sendJson(res, 400, { error: "invalid_grant", error_description: "Refresh token is invalid." });
        try {
          await idTokenFromRefresh(r.rt);
        } catch {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "Portal sign-in is no longer valid." });
        }
        return sendJson(res, 200, issueTokens(r.rt, r.uid));
      }
      return sendJson(res, 400, { error: "unsupported_grant_type" });
    }
    return sendJson(res, 404, { error: "not_found" });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (route === "authorize" && req.method === "POST") {
      return sendJson(res, status, { error: "access_denied", error_description: err.message || "Sign-in failed." });
    }
    return sendJson(res, status, { error: "server_error", error_description: err.message || "Unexpected error." });
  }
}
