// Server access to Firestore for functions that must do more than the caller may do. Not a route.
// Needs FIREBASE_SERVICE_ACCOUNT (Vercel project settings), the variable api/grade.js also uses.
import { createRemoteJWKSet, jwtVerify, SignJWT, importPKCS8 } from "jose";
import { HttpError, PROJECT_ID } from "./_mcp-lib.js";

const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

/** The uid of the signed-in caller, from the Firebase ID token in the Authorization header. */
export async function callerUid(req) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new HttpError(401, "Missing sign-in token.");
  try {
    const { payload } = await jwtVerify(token, GOOGLE_JWKS, {
      issuer: `https://securetoken.google.com/${PROJECT_ID}`,
      audience: PROJECT_ID,
    });
    if (!payload.sub) throw new Error("no subject");
    return payload.sub;
  } catch {
    throw new HttpError(401, "Invalid or expired sign-in token. Reload the page and try again.");
  }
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

let cache = { token: "", expires: 0 };

export async function serverToken() {
  if (cache.token && cache.expires > Date.now() + 60_000) return cache.token;
  const sa = serviceAccount();
  if (!sa) throw new HttpError(503, "Server marking is not set up: FIREBASE_SERVICE_ACCOUNT is missing in Vercel.");
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/datastore" })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(sa.client_email)
    .setSubject(sa.client_email)
    .setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(await importPKCS8(sa.private_key, "RS256"));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!res.ok) throw new HttpError(503, "The server could not sign in to Firebase (check FIREBASE_SERVICE_ACCOUNT).");
  const json = await res.json();
  cache = { token: json.access_token, expires: Date.now() + Number(json.expires_in || 3600) * 1000 };
  return cache.token;
}
