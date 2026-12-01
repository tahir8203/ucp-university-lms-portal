// Vercel serverless function: AI-suggested mark for one assignment submission.
//
// POST /api/grade   { "submissionId": "..." }   Authorization: Bearer <Firebase ID token>
//
// - The Anthropic key is read from the ANTHROPIC_API_KEY environment variable (Vercel project settings).
// - The caller's Firebase ID token is verified here, then every Firestore read/write is made through the
//   Firestore REST API *as that teacher*, so the normal security rules still apply.
// - The caller must be a teacher and the owner of the submission's assignment.
// - The suggestion is written to assignmentAiReviews/{submissionId}, a teacher-only collection.
//   The student's submission (and its final `grade`) is not touched; the teacher returns the mark from the UI.

import Anthropic from "@anthropic-ai/sdk";
import { createRemoteJWKSet, jwtVerify, SignJWT, importPKCS8 } from "jose";
import mammoth from "mammoth";
import JSZip from "jszip";

export const config = { maxDuration: 120 };

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "quiz-lms-d8f96";
const MODEL = "claude-opus-5-5";
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

const MAX_TEXT_CHARS = 180_000;
const TEXT_EXT = /\.(txt|md|kt|kts|java|xml|gradle|json|c|h|cpp|hpp|cc|py|php|sql|js|ts|html|css|l|y|lex|yacc|csv|properties)$/i;
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- Auth ----------
async function verifyIdToken(req) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new HttpError(401, "Missing sign-in token.");
  try {
    const { payload } = await jwtVerify(token, GOOGLE_JWKS, {
      issuer: `https://securetoken.google.com/${PROJECT_ID}`,
      audience: PROJECT_ID,
    });
    if (!payload.sub) throw new Error("no subject");
    return { uid: payload.sub, token };
  } catch {
    throw new HttpError(401, "Invalid or expired sign-in token. Reload the page and try again.");
  }
}

// ---------- Server access (optional): Firebase service account from FIREBASE_SERVICE_ACCOUNT ----------
// Needed only for marking triggered by a student's own upload: the student may not read the
// teacher-only model answer or write the teacher-only AI review, so the server does it itself.
let adminTokenCache = { token: "", expires: 0 };

function serviceAccount() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  if (!raw) return null;
  try {
    const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const sa = JSON.parse(json);
    return sa.client_email && sa.private_key ? sa : null;
  } catch {
    return null;
  }
}

async function getAdminToken() {
  const sa = serviceAccount();
  if (!sa) return "";
  if (adminTokenCache.token && adminTokenCache.expires > Date.now() + 60_000) return adminTokenCache.token;
  const key = await importPKCS8(sa.private_key, "RS256");
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/datastore" })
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
  if (!res.ok) throw new HttpError(502, "Server could not sign in to Firebase (check FIREBASE_SERVICE_ACCOUNT).");
  const json = await res.json();
  adminTokenCache = { token: json.access_token, expires: Date.now() + Number(json.expires_in || 3600) * 1000 };
  return adminTokenCache.token;
}

// ---------- Firestore REST (as the signed-in teacher, or as the server) ----------
function fromValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("mapValue" in v) return fromFields(v.mapValue.fields || {});
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromValue);
  return null;
}

function fromFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fromValue(v)]));
}

function toValue(v) {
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

async function fsGet(token, path) {
  const res = await fetch(`${FIRESTORE}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (res.status === 403) throw new HttpError(403, "Not found, or you do not have access to it.");
  if (!res.ok) throw new HttpError(502, `Firestore read failed (${res.status}).`);
  const json = await res.json();
  return fromFields(json.fields || {});
}

async function fsListChunks(token, fileId) {
  const docs = [];
  let pageToken = "";
  do {
    const url = `${FIRESTORE}/filePayloads/${encodeURIComponent(fileId)}/chunks?pageSize=50${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new HttpError(502, `Could not read the submitted file (${res.status}).`);
    const json = await res.json();
    for (const d of json.documents || []) docs.push(fromFields(d.fields || {}));
    pageToken = json.nextPageToken || "";
  } while (pageToken);
  return docs.sort((a, b) => Number(a.idx) - Number(b.idx));
}

async function fsSet(token, path, data) {
  const body = { fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)])) };
  const res = await fetch(`${FIRESTORE}/${path}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 403) {
    throw new HttpError(403, "Saving the AI suggestion was refused by Firestore rules (assignmentAiReviews rule not deployed?).");
  }
  if (!res.ok) throw new HttpError(502, `Could not save the AI suggestion (${res.status}).`);
}

// Update only the given fields of an existing document.
async function fsUpdate(token, path, data) {
  const mask = Object.keys(data).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
  const body = { fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)])) };
  const res = await fetch(`${FIRESTORE}/${path}?${mask}&currentDocument.exists=true`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new HttpError(502, `Could not save the provisional mark (${res.status}).`);
}

// ---------- Submission file -> Claude content blocks ----------
async function loadSubmissionFile(token, submission) {
  if (!submission.fileId) {
    throw new HttpError(422, "This submission has no stored file (only Firestore-stored uploads can be AI-marked).");
  }
  const meta = await fsGet(token, `filePayloads/${encodeURIComponent(submission.fileId)}`);
  if (!meta) throw new HttpError(404, "Submitted file not found.");
  const chunks = await fsListChunks(token, submission.fileId);
  const dataUrl = chunks.map((c) => c.data || "").join("");
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 0) throw new HttpError(422, "Submitted file is empty or unreadable.");
  return {
    name: String(meta.name || submission.fileName || "submission"),
    type: String(meta.type || ""),
    base64: dataUrl.slice(comma + 1),
  };
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

function clip(text, budget) {
  if (text.length <= budget.left) {
    budget.left -= text.length;
    return text;
  }
  const part = text.slice(0, Math.max(0, budget.left));
  budget.left = 0;
  return `${part}\n[... file cut here: the submission is longer than the marking limit ...]`;
}

async function fileToBlocks(file, budget, depth = 0) {
  const ext = extOf(file.name);
  const buf = Buffer.from(file.base64, "base64");

  if (ext === "pdf" || file.type === "application/pdf") {
    return [
      { type: "text", text: `File: ${file.name} (PDF)` },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } },
    ];
  }
  if (IMAGE_TYPES[ext]) {
    return [
      { type: "text", text: `File: ${file.name} (image)` },
      { type: "image", source: { type: "base64", media_type: IMAGE_TYPES[ext], data: buf.toString("base64") } },
    ];
  }
  if (ext === "docx") {
    const { value } = await mammoth.extractRawText({ buffer: buf });
    return [{ type: "text", text: `File: ${file.name} (Word document text)\n\n${clip(value || "", budget)}` }];
  }
  if (TEXT_EXT.test(file.name) || /^text\//.test(file.type)) {
    return [{ type: "text", text: `File: ${file.name}\n\n${clip(buf.toString("utf8"), budget)}` }];
  }
  if (ext === "zip" && depth === 0) {
    const zip = await JSZip.loadAsync(buf);
    const entries = Object.values(zip.files)
      .filter((e) => !e.dir)
      .filter((e) => !/(^|\/)(build|\.gradle|\.idea|node_modules|\.git|__MACOSX)\//.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const blocks = [{ type: "text", text: `File: ${file.name} (ZIP). Contents:\n${entries.map((e) => `- ${e.name}`).join("\n").slice(0, 8000)}` }];
    let pdfOrImages = 0;
    for (const e of entries) {
      if (budget.left <= 0) break;
      const innerExt = extOf(e.name);
      const isText = TEXT_EXT.test(e.name);
      const isRich = innerExt === "pdf" || innerExt === "docx" || IMAGE_TYPES[innerExt];
      if (!isText && !isRich) continue;
      if (isRich && innerExt !== "docx") {
        if (pdfOrImages >= 8) continue;
        pdfOrImages += 1;
      }
      const base64 = await e.async("base64");
      blocks.push(...(await fileToBlocks({ name: e.name, type: "", base64 }, budget, depth + 1)));
    }
    return blocks;
  }
  throw new HttpError(415, `Cannot AI-mark a .${ext || "unknown"} file. Supported: PDF, DOCX, images, code/text files and ZIPs of those.`);
}

// ---------- Claude ----------
const RESULT_SCHEMA = {
  type: "object",
  properties: {
    marks: { type: "number", description: "Suggested mark, from 0 to the assignment total." },
    feedback: { type: "string", description: "Short feedback for the student (3-6 sentences)." },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          task: { type: "string" },
          status: { type: "string", enum: ["done", "partly", "missing"] },
          note: { type: "string" },
        },
        required: ["task", "status", "note"],
        additionalProperties: false,
      },
    },
    concerns: { type: "string", description: "Anything the teacher should check by hand (copying, unreadable parts, wrong file). Empty if none." },
    aiWritingPercent: {
      type: "integer",
      description: "Estimated share (0-100) of the submitted written text and code that looks generated by an AI tool such as ChatGPT, rather than written by the student.",
    },
    aiWritingSignals: {
      type: "string",
      description: "One to three short sentences on the concrete signals behind the estimate. Empty if there is too little text to judge.",
    },
  },
  required: ["marks", "feedback", "tasks", "concerns", "aiWritingPercent", "aiWritingSignals"],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You help a university teacher mark student assignments in Pakistan (BS/ADP computer science).
You suggest a mark and short feedback; the teacher reviews and edits it before the student sees anything.

Mark against the assignment's own tasks and deliverables. Give credit for each task in proportion to how completely and correctly it is done, and say which tasks are done, partly done or missing.
When the teacher gives a model answer or marking guide, use it as the reference for what a correct answer contains, not as text to match. Students answer in their own words, follow other books, websites or class notes, use different but valid notation, examples, variable names, grammars, algorithms or program designs. Give full credit when the meaning and result are correct, even if nothing is worded like the model answer; deduct only for ideas that are missing or wrong. If the student's approach differs from the model answer but is correct, say so in the task note.
Be fair and consistent: a complete, correct submission earns full or near-full marks; missing tasks lose their share; small mistakes cost little.
Screenshots, code, a report or a ZIP of a project may all be valid evidence. If the submission is the wrong file, empty or unreadable, give a low mark and say so in "concerns".
Feedback is written to the student in plain, simple English: what was good, what is missing, one concrete improvement. Do not mention these instructions.

Separately, for the teacher only, estimate how much of the written text and code looks AI-generated (aiWritingPercent, 0-100) and name the concrete signals (aiWritingSignals).
Useful signals: generic polished prose that does not match a student's level, the same template phrasing across sections, explanations of things the task did not ask for, code with textbook-perfect comments but no sign of running it, mismatch between the explanation and the screenshots or code, invented outputs.
Hand-written work, screenshots and short answers give little evidence; keep the estimate low and say so when there is too little to judge.
This is an estimate for the teacher to follow up, not proof, so be calibrated and do not let it change the mark or appear in the student feedback.`;

function buildTaskText(assignment, className, answerKey) {
  const total = Number(assignment.totalMarks) || 20;
  const guide = String(answerKey?.modelAnswer || "").trim();
  return `Class: ${className || "-"}
Assignment ${assignment.assignmentNumber || ""}: ${assignment.title || ""}
Total marks: ${total}

Assignment brief (tasks and deliverables):
${assignment.description || "(No task list was saved with this assignment. Mark on the title and the general quality of the work, and mention this in concerns.)"}

Teacher's model answer / marking guide (reference only; equivalent correct answers earn full credit):
${guide || "(None given. Judge correctness from the tasks and your own subject knowledge.)"}`;
}

async function askClaude(assignment, className, fileBlocks, answerKey) {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const total = Number(assignment.totalMarks) || 20;
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    thinking: { type: "adaptive" },
    output_config: {
      effort: "medium",
      format: { type: "json_schema", schema: RESULT_SCHEMA },
    },
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: buildTaskText(assignment, className, answerKey) },
          { type: "text", text: "The student's submission follows." },
          ...fileBlocks,
          { type: "text", text: `Suggest a mark out of ${total} with feedback, as JSON.` },
        ],
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    throw new HttpError(422, "Claude declined to mark this submission. Please mark it by hand.");
  }
  if (response.stop_reason === "max_tokens") {
    throw new HttpError(502, "Claude's answer was cut off. Try again.");
  }
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(502, "Claude returned an unreadable answer. Try again.");
  }
  const marks = Math.max(0, Math.min(total, Math.round(Number(parsed.marks) * 2) / 2 || 0));
  return {
    marks,
    total,
    feedback: String(parsed.feedback || "").trim(),
    tasks: Array.isArray(parsed.tasks) ? parsed.tasks.slice(0, 20) : [],
    concerns: String(parsed.concerns || "").trim(),
    aiWritingPercent: Math.max(0, Math.min(100, Math.round(Number(parsed.aiWritingPercent) || 0))),
    aiWritingSignals: String(parsed.aiWritingSignals || "").trim(),
    model: response.model || MODEL,
  };
}

// ---------- Handler ----------
// Callers:
// - the owning teacher: { submissionId } re-runs marking; { dryRun: true, assignmentId, sample: {name, type, base64} }
//   marks a sample file and returns the result without saving anything (for testing).
// - the student who owns the submission: { submissionId } right after uploading. Needs FIREBASE_SERVICE_ACCOUNT.
//   A student can trigger marking once per submission.
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

function reviewFromResult(result, { teacherId, submissionId, submission, assignment, fileName, triggeredBy }) {
  return {
    teacherId,
    submissionId,
    assignmentId: String(submission.assignmentId || ""),
    classId: String(assignment.classId || ""),
    studentKey: String(submission.studentKey || ""),
    aiSuggestedMarks: result.marks,
    aiTotalMarks: result.total,
    aiFeedback: result.feedback,
    aiTaskNotes: result.tasks.map((t) => ({
      task: String(t.task || ""),
      status: String(t.status || ""),
      note: String(t.note || ""),
    })),
    aiConcerns: result.concerns,
    aiWritingPercent: result.aiWritingPercent,
    aiWritingSignals: result.aiWritingSignals,
    aiModel: result.model,
    aiFileName: fileName,
    aiTriggeredBy: triggeredBy,
    aiGeneratedAt: new Date(),
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }
  try {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new HttpError(503, "AI marking is not set up yet: ANTHROPIC_API_KEY is missing in Vercel.");
    }
    const { uid, token } = await verifyIdToken(req);
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const adminToken = await getAdminToken().catch(() => "");

    const me = await fsGet(token, `users/${encodeURIComponent(uid)}`).catch(() => null);
    const isTeacher = me?.role === "teacher";

    // ----- Teacher dry run: mark a sample file, save nothing -----
    if (body.dryRun) {
      if (!isTeacher) throw new HttpError(403, "Only teachers can run a test.");
      const assignmentId = String(body.assignmentId || "");
      if (!ID_RE.test(assignmentId)) throw new HttpError(400, "Missing assignmentId.");
      const assignment = await fsGet(token, `assignments/${encodeURIComponent(assignmentId)}`);
      if (!assignment || assignment.teacherId !== uid) throw new HttpError(403, "You do not own this assignment.");
      const klass = assignment.classId ? await fsGet(token, `classes/${encodeURIComponent(assignment.classId)}`) : null;
      const answerKey = await fsGet(token, `assignmentKeys/${encodeURIComponent(assignmentId)}`).catch(() => null);
      const sample = body.sample || {};
      if (!sample.base64 || !sample.name) throw new HttpError(400, "Missing sample file.");
      const blocks = await fileToBlocks({ name: String(sample.name), type: String(sample.type || ""), base64: String(sample.base64) }, { left: MAX_TEXT_CHARS });
      const result = await askClaude(assignment, klass?.name || "", blocks, answerKey);
      return res.status(200).json({ ok: true, dryRun: true, usedModelAnswer: !!answerKey?.modelAnswer, result });
    }

    const submissionId = String(body.submissionId || "").trim();
    if (!ID_RE.test(submissionId)) throw new HttpError(400, "Missing or invalid submissionId.");

    // ----- Who is calling, and with which access do we read? -----
    let readToken;
    let triggeredBy;
    let submission;
    if (isTeacher) {
      readToken = token; // the teacher's own permissions (rules apply)
      triggeredBy = "teacher";
      submission = await fsGet(readToken, `assignmentSubmissions/${encodeURIComponent(submissionId)}`);
      if (!submission) throw new HttpError(404, "Submission not found.");
      if (submission.teacherId !== uid) throw new HttpError(403, "This submission belongs to another teacher.");
    } else {
      if (!adminToken) {
        throw new HttpError(503, "Instant AI marking is not switched on yet. Your teacher will mark your work.");
      }
      readToken = adminToken;
      triggeredBy = "student-upload";
      const account = await fsGet(adminToken, `studentAccounts/${encodeURIComponent(uid)}`);
      if (!account?.studentKey) throw new HttpError(403, "Only the student who submitted can request AI marking.");
      submission = await fsGet(adminToken, `assignmentSubmissions/${encodeURIComponent(submissionId)}`);
      if (!submission) throw new HttpError(404, "Submission not found.");
      if (submission.studentKey !== account.studentKey) throw new HttpError(403, "This is not your submission.");
      if (submission.status === "reviewed") throw new HttpError(409, "Your teacher has already marked this submission.");
      const existing = await fsGet(adminToken, `assignmentAiReviews/${encodeURIComponent(submissionId)}`);
      if (existing) throw new HttpError(409, "This submission has already been AI-marked.");
    }

    const assignment = await fsGet(readToken, `assignments/${encodeURIComponent(String(submission.assignmentId || ""))}`);
    if (!assignment || assignment.teacherId !== submission.teacherId) throw new HttpError(403, "Assignment not found for this submission.");
    const teacherId = String(assignment.teacherId);
    const klass = assignment.classId ? await fsGet(readToken, `classes/${encodeURIComponent(assignment.classId)}`) : null;
    const answerKey = await fsGet(readToken, `assignmentKeys/${encodeURIComponent(String(submission.assignmentId))}`).catch(() => null);

    const file = await loadSubmissionFile(readToken, submission);
    const blocks = await fileToBlocks(file, { left: MAX_TEXT_CHARS });
    const result = await askClaude(assignment, klass?.name || "", blocks, answerKey);

    // Full review (incl. AI-written estimate) is teacher-only.
    const review = reviewFromResult(result, { teacherId, submissionId, submission, assignment, fileName: file.name, triggeredBy });
    await fsSet(readToken, `assignmentAiReviews/${encodeURIComponent(submissionId)}`, review);

    // Provisional mark, feedback and AI-content percentage the student may see until the teacher returns the final mark.
    if (submission.status !== "reviewed") {
      await fsUpdate(readToken, `assignmentSubmissions/${encodeURIComponent(submissionId)}`, {
        aiMarks: result.marks,
        aiTotalMarks: result.total,
        aiFeedback: result.feedback,
        aiWritingPercent: result.aiWritingPercent,
        aiStatus: "provisional",
        aiMarkedAt: new Date(),
      });
    }

    if (!isTeacher) {
      // Students get the provisional mark, feedback and the AI-content percentage (not the teacher's notes).
      return res.status(200).json({ ok: true, provisional: { marks: result.marks, total: result.total, feedback: result.feedback, aiWritingPercent: result.aiWritingPercent } });
    }
    return res.status(200).json({
      ok: true,
      usedModelAnswer: !!answerKey?.modelAnswer,
      review: { ...review, aiGeneratedAt: review.aiGeneratedAt.toISOString() },
    });
  } catch (err) {
    if (err instanceof Anthropic.APIError) {
      const status = err.status === 429 ? 429 : 502;
      return res.status(status).json({ error: `Claude API error (${err.status}): ${err.message}` });
    }
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) console.error("grade error", err);
    return res.status(status).json({ error: err.message || "AI marking failed." });
  }
}

// Exposed for local tests only.
export const _internal = { fileToBlocks, fromFields, toValue, extOf, getAdminToken, fsUpdate, buildTaskText };
