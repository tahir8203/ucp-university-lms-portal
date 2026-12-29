// Claude connector: a remote MCP server (Streamable HTTP, JSON responses) for the University LMS.
//
// URL to add in Claude (Settings -> Connectors -> Add custom connector):  https://<portal>/mcp
// Sign-in is OAuth (api/oauth.js): the teacher signs in with their normal portal account, and every
// tool runs through the Firestore REST API as that teacher, so the portal's security rules apply.
// Writes use the same document shapes as js/teacher.js, so the portal and the Android app show the
// changes immediately (they listen with onSnapshot).

import {
  HttpError, unseal, idTokenFromRefresh, staffProfile, baseUrl, cors, readBody,
  fsGet, fsQuery, fsCreate, fsSet, fsUpdate, fsDelete, fsCommit, newId,
} from "./_mcp-lib.js";
import { splitAnswers, withAnswers, countAnswers, carriesAnswers } from "../js/quiz-key.js";
import { mcqSecondsOf, sqSecondsOf, withQuestionTimes } from "../js/quiz-time.js";

export const config = { maxDuration: 60 };

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TZ = "+05:00"; // Pakistan time; dates without a zone are read as PKT

const INSTRUCTIONS = `Tools for a teacher's University LMS portal (classes, quizzes, assignments, lectures, announcements, marks).
Always call list_classes first to get class ids; refer to classes by name and subject when talking to the teacher.
Dates without a time zone are Pakistan time (UTC+05:00). Quiz MCQs need exactly 4 options and one correct option.
Before replacing or overwriting an existing quiz that already has student attempts, confirm with the teacher.
Changes appear live in the web portal and the mobile app.`;

// ---------- small helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const textToHtml = (s) => esc(String(s || "").trim()).replace(/\r?\n/g, "<br>");
const htmlToText = (s) => String(s || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").trim();

function bad(message) {
  return new HttpError(400, message);
}

function need(args, key, label = key) {
  const v = args?.[key];
  if (v === undefined || v === null || String(v).trim() === "") throw bad(`${label} is required.`);
  return v;
}

// "2026-12-08", "08-12-2026", "2026-12-08 14:30", ISO with zone ... -> ISO string
function toIso(input, { endOfDay = true } = {}) {
  let s = String(input || "").trim();
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(.*)$/.exec(s);
  if (dmy) s = `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}${dmy[4]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T${endOfDay ? "23:59:00" : "00:00:00"}${TZ}`;
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) s = `${s.replace(" ", "T")}${s.length === 16 ? ":00" : ""}${TZ}`;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw bad(`Could not read the date "${input}". Use YYYY-MM-DD or YYYY-MM-DD HH:mm.`);
  return d.toISOString();
}

function toDay(input) {
  let s = String(input || "").trim();
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (dmy) s = `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad(`Use YYYY-MM-DD for dates (got "${input}").`);
  return s;
}

function pkTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 5 * 3600_000).toISOString().replace("T", " ").slice(0, 16) + " PKT";
}

function mine(ctx) {
  return ctx.role === "admin" ? [] : [["teacherId", ctx.uid]];
}

async function getClass(ctx, classId) {
  const c = await fsGet(ctx.token, `classes/${encodeURIComponent(String(classId))}`);
  if (!c || (ctx.role !== "admin" && c.teacherId !== ctx.uid)) throw bad(`Class ${classId} not found. Call list_classes for valid ids.`);
  return c;
}

async function getOwned(ctx, collection, id, label) {
  const d = await fsGet(ctx.token, `${collection}/${encodeURIComponent(String(id))}`);
  if (!d || (ctx.role !== "admin" && d.teacherId !== ctx.uid)) throw bad(`${label} ${id} not found.`);
  return d;
}

function classLabel(c) {
  return `${c.name || ""} - ${c.subject || ""}${c.semester ? ` (${c.semester})` : ""}`.trim();
}

// A saved quiz with its answers, which are kept apart from it (quizKeys, teacher only).
async function fullQuiz(ctx, quiz) {
  return withAnswers(quiz, await fsGet(ctx.token, `quizKeys/${encodeURIComponent(quiz.id)}`));
}

// Saves a quiz and its answer key together. `existing`: the saved quiz it replaces, if any.
async function saveLiveQuiz(ctx, live, existing, now) {
  const { questions, answers } = splitAnswers(withQuestionTimes(live.questions, live));
  const quizId = existing?.id || newId();
  const oldKey = existing ? await fsGet(ctx.token, `quizKeys/${encodeURIComponent(quizId)}`) : null;
  const key = {
    teacherId: live.teacherId, classId: live.classId, answers, updatedAt: now,
    sealedAt: oldKey?.sealedAt ? new Date(oldKey.sealedAt) : now,
  };
  await fsCommit(ctx.token, [
    existing ? { path: `quizzes/${quizId}`, update: { ...live, questions } } : { path: `quizzes/${quizId}`, set: { ...live, questions, createdAt: now } },
    { path: `quizKeys/${quizId}`, set: key },
  ]);
  return quizId;
}

// Seconds for every MCQ / every short question, from the connector's arguments.
function checkSeconds(value, name, min) {
  const n = Number(value);
  if (!Number.isFinite(n) || n > 7200 || (n < 5 && n !== min)) throw bad(`${name} must be ${min === 0 ? "0 (no timer) or " : ""}between 5 and 7200 seconds.`);
  return Math.round(n);
}
const timesFrom = (a) => ({
  ...(a.mcq_seconds !== undefined ? { mcqTimeSec: checkSeconds(a.mcq_seconds, "mcq_seconds", 5) } : {}),
  ...(a.short_question_seconds !== undefined ? { sqTimeSec: checkSeconds(a.short_question_seconds, "short_question_seconds", 0) } : {}),
});

const LETTERS = { a: 1, b: 2, c: 3, d: 4 };

function buildQuestion(raw, i) {
  const n = i + 1;
  const type = String(raw?.type || (raw?.options ? "mcq" : "theory")).toLowerCase() === "theory" ? "theory" : "mcq";
  const prompt = String(raw?.question || raw?.prompt || "").trim();
  if (!prompt) throw bad(`Question ${n} has no text.`);
  if (type === "mcq") {
    const options = Array.isArray(raw.options) ? raw.options.map((o) => String(o ?? "").trim()) : [];
    if (options.length !== 4 || options.some((o) => !o)) throw bad(`Question ${n} needs exactly 4 non-empty options.`);
    let correct = raw.correct ?? raw.answer;
    let idx = 0;
    if (typeof correct === "number" || /^\d+$/.test(String(correct ?? ""))) idx = Number(correct);
    else if (LETTERS[String(correct || "").trim().toLowerCase()]) idx = LETTERS[String(correct).trim().toLowerCase()];
    else idx = options.findIndex((o) => o.toLowerCase() === String(correct || "").trim().toLowerCase()) + 1;
    if (!(idx >= 1 && idx <= 4)) throw bad(`Question ${n}: "correct" must be 1-4, A-D, or the exact option text.`);
    return {
      type, promptHtml: textToHtml(prompt), options, correctIndex: idx, theoryAnswer: "",
      imageDataUrl: "", imageName: "", questionTimeSec: 0, maxMarks: 1,
    };
  }
  const marks = Number(raw.marks);
  return {
    type, promptHtml: textToHtml(prompt), options: ["", "", "", ""], correctIndex: 1,
    theoryAnswer: String(raw.model_answer || raw.answer || "").trim(),
    imageDataUrl: "", imageName: "", questionTimeSec: 0, maxMarks: Number.isFinite(marks) && marks > 0 ? marks : 5,
  };
}

// One timer for the whole class: from the moment of publishing (or opening again) for durationMin minutes.
function quizClock(q, now = new Date()) {
  const start = new Date(q.startedAt || q.publishedAt || NaN);
  if (q.status !== "published" || !q.acceptingAttempts || Number.isNaN(start.getTime())) return {};
  const end = new Date(start.getTime() + Math.max(1, Number(q.durationMin) || 1) * 60000);
  const over = now >= end;
  return { timerEndsAt: end.toISOString(), timeIsOver: over, ...(over ? {} : { minutesLeft: Math.ceil((end - now) / 60000) }) };
}

function quizSummary(q, kind) {
  const questions = q.questions || [];
  return {
    id: q.id,
    kind, // "quiz" (saved in portal) or "draft"
    classId: q.classId,
    quizNumber: q.quizNumber,
    title: q.title,
    status: kind === "draft" ? "draft" : q.status,
    acceptingAttempts: kind === "draft" ? false : !!q.acceptingAttempts,
    ...(kind === "draft" ? {} : quizClock(q)),
    durationMin: q.durationMin,
    mcqSeconds: mcqSecondsOf(q),
    shortQuestionSeconds: sqSecondsOf(q), // 0 = no timer of their own
    scheduledDate: q.scheduledDate || "",
    questions: questions.length,
    mcq: questions.filter((x) => x.type !== "theory").length,
    totalMarks: questions.reduce((s, x) => s + (x.type === "theory" ? Number(x.maxMarks || 5) : 1), 0),
    antiCheat: q.antiCheatEnabled !== false,
  };
}

// ---------- tools ----------
const S = (props, required = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });
const bool = (description) => ({ type: "boolean", description });

const QUESTION_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["mcq", "theory"], description: "mcq (default) or theory (short/long answer)" },
    question: str("Question text (plain text; new lines allowed)"),
    options: { type: "array", items: { type: "string" }, minItems: 4, maxItems: 4, description: "MCQ only: exactly 4 options, without A/B/C/D prefixes" },
    correct: { type: ["string", "number"], description: "MCQ only: correct option as 1-4, A-D, or the exact option text" },
    model_answer: str("Theory only: model answer used for marking"),
    marks: num("Theory only: marks for this question (default 5). MCQs are 1 mark each."),
  },
  required: ["question"],
};

const TOOLS = [
  {
    name: "whoami",
    description: "Show which portal account the connector is signed in as.",
    inputSchema: S({}),
    annotations: { readOnlyHint: true, title: "Who am I" },
    run: async (ctx) => ({ name: ctx.name, email: ctx.email, role: ctx.role, uid: ctx.uid }),
  },
  {
    name: "list_classes",
    description: "List the teacher's classes with ids, subject, semester and number of students. Call this first.",
    inputSchema: S({}),
    annotations: { readOnlyHint: true, title: "List classes" },
    run: async (ctx) => {
      const [classes, enrollments] = await Promise.all([
        fsQuery(ctx.token, "classes", mine(ctx)),
        fsQuery(ctx.token, "enrollments", mine(ctx), { limit: 5000 }),
      ]);
      return classes
        .map((c) => ({
          id: c.id, name: c.name, subject: c.subject, semester: c.semester, teacher: c.teacherName || "",
          students: enrollments.filter((e) => e.classId === c.id).length,
        }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    },
  },
  {
    name: "list_students",
    description: "List students enrolled in a class (roll number and name).",
    inputSchema: S({ class_id: str("Class id from list_classes") }, ["class_id"]),
    annotations: { readOnlyHint: true, title: "List students" },
    run: async (ctx, a) => {
      const c = await getClass(ctx, need(a, "class_id"));
      const rows = await fsQuery(ctx.token, "enrollments", [["classId", c.id], ...mine(ctx)], { limit: 1000 });
      return {
        class: classLabel(c),
        count: rows.length,
        students: rows.map((e) => ({ rollNo: e.rollNo, name: e.studentName })).sort((x, y) => String(x.rollNo).localeCompare(String(y.rollNo))),
      };
    },
  },
  {
    name: "list_quizzes",
    description: "List saved quizzes and drafts, optionally for one class.",
    inputSchema: S({ class_id: str("Optional class id") }),
    annotations: { readOnlyHint: true, title: "List quizzes" },
    run: async (ctx, a) => {
      const where = a.class_id ? [["classId", (await getClass(ctx, a.class_id)).id], ...mine(ctx)] : mine(ctx);
      const [quizzes, drafts, classes] = await Promise.all([
        fsQuery(ctx.token, "quizzes", where),
        fsQuery(ctx.token, "quizDrafts", where),
        fsQuery(ctx.token, "classes", mine(ctx)),
      ]);
      const names = Object.fromEntries(classes.map((c) => [c.id, classLabel(c)]));
      return [...quizzes.map((q) => quizSummary(q, "quiz")), ...drafts.map((q) => quizSummary(q, "draft"))]
        .map((q) => ({ class: names[q.classId] || q.classId, ...q }))
        .sort((x, y) => String(x.class).localeCompare(String(y.class)) || Number(x.quizNumber) - Number(y.quizNumber));
    },
  },
  {
    name: "get_quiz",
    description: "Show one quiz or draft with all questions and the answer key.",
    inputSchema: S({ quiz_id: str("Quiz or draft id from list_quizzes") }, ["quiz_id"]),
    annotations: { readOnlyHint: true, title: "Get quiz" },
    run: async (ctx, a) => {
      const id = String(need(a, "quiz_id"));
      let q = await fsGet(ctx.token, `quizzes/${encodeURIComponent(id)}`);
      let kind = "quiz";
      if (!q) {
        q = await fsGet(ctx.token, `quizDrafts/${encodeURIComponent(id)}`);
        kind = "draft";
      }
      if (!q || (ctx.role !== "admin" && q.teacherId !== ctx.uid)) throw bad(`Quiz ${id} not found.`);
      if (kind === "quiz") q = await fullQuiz(ctx, q);
      return {
        ...quizSummary(q, kind),
        ...(q.keyMissing ? { warning: "The answer key of this quiz could not be read." } : {}),
        attemptLimit: q.attemptLimit || 1,
        antiCheatLimit: q.antiCheatLimit || 3,
        questionList: (q.questions || []).map((x, i) => (x.type === "theory"
          ? { n: i + 1, type: "theory", question: htmlToText(x.promptHtml), marks: x.maxMarks, model_answer: x.theoryAnswer || "" }
          : { n: i + 1, type: "mcq", question: htmlToText(x.promptHtml), options: x.options, correct: q.keyMissing ? null : "ABCD"[Number(x.correctIndex || 1) - 1] })),
      };
    },
  },
  {
    name: "create_quiz",
    description: "Create a quiz for a class from MCQ and/or theory questions. With publish=true it goes live for students immediately "
      + "(replacing any existing quiz with the same number in that class when replace_existing=true); otherwise it is saved as a draft the teacher can review in the portal.",
    inputSchema: S({
      class_id: str("Class id from list_classes"),
      quiz_number: num("Quiz number, e.g. 1"),
      title: str("Quiz title, e.g. 'Quiz 1 - Lecture 4'"),
      duration_min: num("Time limit in minutes"),
      mcq_seconds: num("Seconds for every MCQ, e.g. 90 (default 60). When they end, the question closes. duration_min should be long enough for all questions."),
      short_question_seconds: num("Seconds for every short question, e.g. 300 (default 0 = no timer of their own)"),
      questions: { type: "array", items: QUESTION_SCHEMA, minItems: 1, description: "Questions in order" },
      publish: bool("true = publish now and open for attempts; false (default) = save as draft"),
      scheduled_date: str("Optional planned date YYYY-MM-DD shown to students"),
      anti_cheat: bool("Anti-cheat (tab-switch) protection, default true"),
      anti_cheat_limit: num("Warnings before the attempt locks (1-10, default 3)"),
      attempt_limit: num("Attempts allowed per student (default 1)"),
      replace_existing: bool("Must be true to overwrite an existing quiz with the same number in this class"),
    }, ["class_id", "quiz_number", "title", "duration_min", "questions"]),
    annotations: { title: "Create quiz", destructiveHint: true },
    run: async (ctx, a) => {
      const c = await getClass(ctx, need(a, "class_id"));
      const quizNumber = Number(need(a, "quiz_number"));
      if (!Number.isInteger(quizNumber) || quizNumber < 1) throw bad("quiz_number must be a whole number of 1 or more.");
      const durationMin = Number(need(a, "duration_min"));
      if (!(durationMin >= 1 && durationMin <= 600)) throw bad("duration_min must be between 1 and 600.");
      if (!Array.isArray(a.questions) || !a.questions.length) throw bad("Add at least one question.");
      if (a.questions.length > 200) throw bad("At most 200 questions.");
      const questions = a.questions.map(buildQuestion);
      const teacherId = c.teacherId;
      const now = new Date();
      const payload = {
        teacherId,
        classId: c.id,
        quizNumber,
        title: String(need(a, "title")).trim(),
        durationMin,
        attemptLimit: Math.max(1, Math.min(10, Number(a.attempt_limit) || 1)),
        antiCheatEnabled: a.anti_cheat !== false,
        antiCheatLimit: Math.max(1, Math.min(10, Number(a.anti_cheat_limit) || 3)),
        mcqTimeSec: mcqSecondsOf(), sqTimeSec: sqSecondsOf(), ...timesFrom(a),
        questions,
        scheduledDate: a.scheduled_date ? toDay(a.scheduled_date) : "",
      };
      const existing = (await fsQuery(ctx.token, "quizzes", [["classId", c.id], ...mine(ctx)]))
        .filter((q) => Number(q.quizNumber) === quizNumber);
      const draftId = `${teacherId}_${c.id}_q${quizNumber}`;
      const total = questions.reduce((s, x) => s + (x.type === "theory" ? x.maxMarks : 1), 0);
      if (!a.publish) {
        await fsSet(ctx.token, `quizDrafts/${encodeURIComponent(draftId)}`, { ...payload, status: "draft", updatedAt: now });
        return {
          saved: "draft", draftId, class: classLabel(c), quizNumber, questions: questions.length, totalMarks: total,
          note: existing.length ? `A saved Quiz ${quizNumber} already exists in this class; publishing this draft will replace it.` : "Publish it with set_quiz_status (action publish) or from the portal.",
        };
      }
      if (existing.length && !a.replace_existing) {
        const attempts = await fsQuery(ctx.token, "quizAttempts", [["quizId", existing[0].id], ...mine(ctx)], { limit: 1000 });
        throw bad(`Quiz ${quizNumber} already exists in ${classLabel(c)} ("${existing[0].title}", ${attempts.length} student attempt(s)). `
          + "Ask the teacher, then call again with replace_existing=true, or use another quiz_number.");
      }
      const live = { ...payload, status: "published", acceptingAttempts: true, startedAt: now, publishedAt: now, updatedAt: now };
      const quizId = await saveLiveQuiz(ctx, live, existing[0], now);
      await fsDelete(ctx.token, `quizDrafts/${encodeURIComponent(draftId)}`).catch(() => {});
      return {
        saved: "published", quizId, class: classLabel(c), quizNumber, title: payload.title, durationMin,
        questions: questions.length, totalMarks: total, replaced: existing.length > 0, openForAttempts: true, ...quizClock(live),
        note: "The timer is running for the whole class now. The quiz closes for every student at timerEndsAt.",
      };
    },
  },
  {
    name: "set_quiz_status",
    description: "Change a quiz's state: publish (also publishes a draft), unpublish, open or close attempts, archive, restore. "
      + "Publish and open start one timer for the whole class at once: the quiz closes for every student after its duration, whether or not they opened it. "
      + "Use open again to give a finished quiz a new full time; students who used their attempt cannot take it again.",
    inputSchema: S({
      quiz_id: str("Quiz or draft id from list_quizzes"),
      action: { type: "string", enum: ["publish", "unpublish", "open", "close", "archive", "restore"] },
      anti_cheat: bool("Optional: turn anti-cheat on/off while publishing"),
    }, ["quiz_id", "action"]),
    annotations: { title: "Set quiz status" },
    run: async (ctx, a) => {
      const id = String(need(a, "quiz_id"));
      const action = String(need(a, "action"));
      const now = new Date();
      const quiz = await fsGet(ctx.token, `quizzes/${encodeURIComponent(id)}`);
      if (!quiz) {
        const d = await fsGet(ctx.token, `quizDrafts/${encodeURIComponent(id)}`);
        if (!d || (ctx.role !== "admin" && d.teacherId !== ctx.uid)) throw bad(`Quiz ${id} not found.`);
        if (action !== "publish") throw bad("A draft can only be published.");
        const existing = (await fsQuery(ctx.token, "quizzes", [["classId", d.classId], ...mine(ctx)]))
          .filter((q) => Number(q.quizNumber) === Number(d.quizNumber));
        const live = {
          teacherId: d.teacherId, classId: d.classId, quizNumber: d.quizNumber, title: d.title, durationMin: d.durationMin,
          attemptLimit: d.attemptLimit || 1,
          antiCheatEnabled: a.anti_cheat !== undefined ? !!a.anti_cheat : d.antiCheatEnabled !== false,
          antiCheatLimit: Math.max(1, Math.min(10, Number(d.antiCheatLimit || 3))),
          mcqTimeSec: mcqSecondsOf(d), sqTimeSec: sqSecondsOf(d),
          questions: d.questions || [], scheduledDate: d.scheduledDate || "",
          status: "published", acceptingAttempts: true, startedAt: now, publishedAt: now, updatedAt: now,
        };
        const quizId = await saveLiveQuiz(ctx, live, existing[0], now);
        await fsDelete(ctx.token, `quizDrafts/${encodeURIComponent(id)}`);
        return { published: true, quizId, replacedExisting: existing.length > 0, ...quizClock(live) };
      }
      if (ctx.role !== "admin" && quiz.teacherId !== ctx.uid) throw bad(`Quiz ${id} not found.`);
      let update;
      if (action === "publish") update = { status: "published", acceptingAttempts: true, startedAt: now, ...(a.anti_cheat !== undefined ? { antiCheatEnabled: !!a.anti_cheat } : {}) };
      else if (action === "unpublish") update = { status: "draft", acceptingAttempts: false, startedAt: null };
      else if (action === "open") {
        if (quiz.status !== "published") throw bad("Publish the quiz first.");
        update = { acceptingAttempts: true, startedAt: now };
      } else if (action === "close") update = { acceptingAttempts: false };
      else if (action === "archive") update = { status: "archived", acceptingAttempts: false, archivedAt: now };
      else if (action === "restore") update = { status: "draft", archivedAt: null };
      else throw bad("Unknown action.");
      await fsUpdate(ctx.token, `quizzes/${encodeURIComponent(id)}`, { ...update, updatedAt: now });
      const after = { ...quiz, ...update };
      return { quizId: id, title: quiz.title, status: after.status, acceptingAttempts: !!after.acceptingAttempts, ...quizClock(after) };
    },
  },
  {
    name: "delete_quiz_draft",
    description: "Delete an unpublished quiz draft (published quizzes are archived with set_quiz_status instead).",
    inputSchema: S({ draft_id: str("Draft id from list_quizzes (kind = draft)") }, ["draft_id"]),
    annotations: { title: "Delete quiz draft", destructiveHint: true },
    run: async (ctx, a) => {
      const d = await getOwned(ctx, "quizDrafts", need(a, "draft_id"), "Draft");
      await fsDelete(ctx.token, `quizDrafts/${encodeURIComponent(d.id)}`);
      return { deleted: true, draftId: d.id, title: d.title };
    },
  },
  {
    name: "update_quiz_settings",
    description: "Change a saved quiz's title, time limit, time per question, planned date or anti-cheat settings (question texts and answers are not changed). "
      + "While the quiz is running, a longer time limit gives every student more time, also those inside it.",
    inputSchema: S({
      quiz_id: str("Quiz id"),
      title: str("New title"),
      duration_min: num("New time limit in minutes"),
      mcq_seconds: num("Seconds for every MCQ, e.g. 90. Students already inside a running quiz keep the old time."),
      short_question_seconds: num("Seconds for every short question, 0 = no timer of their own"),
      scheduled_date: str("Planned date YYYY-MM-DD"),
      anti_cheat: bool("Anti-cheat on/off"),
      anti_cheat_limit: num("Warnings before lock (1-10)"),
      attempt_limit: num("Attempts allowed per student"),
    }, ["quiz_id"]),
    annotations: { title: "Update quiz settings" },
    run: async (ctx, a) => {
      const id = String(need(a, "quiz_id"));
      const quiz = await getOwned(ctx, "quizzes", id, "Quiz");
      const u = {};
      if (a.title) u.title = String(a.title).trim();
      if (a.duration_min !== undefined) {
        if (!(Number(a.duration_min) >= 1)) throw bad("duration_min must be at least 1.");
        u.durationMin = Number(a.duration_min);
      }
      if (a.scheduled_date) u.scheduledDate = toDay(a.scheduled_date);
      if (a.anti_cheat !== undefined) u.antiCheatEnabled = !!a.anti_cheat;
      if (a.anti_cheat_limit !== undefined) u.antiCheatLimit = Math.max(1, Math.min(10, Number(a.anti_cheat_limit) || 3));
      if (a.attempt_limit !== undefined) u.attemptLimit = Math.max(1, Math.min(10, Number(a.attempt_limit) || 1));
      const times = timesFrom(a);
      Object.assign(u, times);
      if (!Object.keys(u).length) throw bad("Nothing to change.");
      const now = new Date();
      if (Object.keys(times).length) {
        // Every question carries its time, so the new one is written into all questions of that type.
        const plain = (quiz.questions || []).map((q) => ((q.type === "theory" ? times.sqTimeSec : times.mcqTimeSec) === undefined ? q : { ...q, questionTimeSec: 0 }));
        const questions = withQuestionTimes(plain, { ...quiz, ...times });
        if (carriesAnswers(questions)) await saveLiveQuiz(ctx, { ...u, teacherId: quiz.teacherId, classId: quiz.classId, questions, updatedAt: now }, quiz, now);
        else await fsUpdate(ctx.token, `quizzes/${encodeURIComponent(id)}`, { ...u, questions, updatedAt: now });
      } else await fsUpdate(ctx.token, `quizzes/${encodeURIComponent(id)}`, { ...u, updatedAt: now });
      return { quizId: id, title: u.title || quiz.title, changed: Object.keys(u) };
    },
  },
  {
    name: "quiz_results",
    description: "Results of a quiz: each student's score, anti-cheat flags, and who has not attempted yet.",
    inputSchema: S({ quiz_id: str("Quiz id") }, ["quiz_id"]),
    annotations: { readOnlyHint: true, title: "Quiz results" },
    run: async (ctx, a) => {
      const quiz = await fullQuiz(ctx, await getOwned(ctx, "quizzes", need(a, "quiz_id"), "Quiz"));
      const [attempts, enrollments] = await Promise.all([
        fsQuery(ctx.token, "quizAttempts", [["quizId", quiz.id], ...mine(ctx)], { limit: 2000 }),
        fsQuery(ctx.token, "enrollments", [["classId", quiz.classId], ...mine(ctx)], { limit: 1000 }),
      ]);
      const total = (quiz.questions || []).reduce((s, x) => s + (x.type === "theory" ? Number(x.maxMarks || 5) : 1), 0);
      // An attempt the server has not marked yet (sent seconds ago) is counted here.
      const mcqMarks = (t) => t.marking?.correct ?? (quiz.keyMissing ? 0 : countAnswers(quiz.questions, t.answers).correct);
      const rows = attempts.map((t) => ({
        rollNo: t.studentRollNo, name: t.studentName, attemptNo: t.attemptNo || 1,
        score: Number(t.finalScore ?? (Number(t.mcqScore ?? t.score ?? mcqMarks(t)) + Number(t.theoryScore || 0))),
        outOf: Number(t.totalPossible || total),
        theoryPending: !!t.theoryPending,
        antiCheatWarnings: t.antiCheatTriggered ? Number(t.antiCheatViolationCount || 0) : 0,
        locked: !!t.locked,
        submitted: pkTime(t.submittedAt),
      })).sort((x, y) => String(x.rollNo).localeCompare(String(y.rollNo)));
      const done = new Set(attempts.map((t) => String(t.studentRollNo || "").trim().toLowerCase()));
      const missing = enrollments.filter((e) => !done.has(String(e.rollNo || "").trim().toLowerCase()))
        .map((e) => ({ rollNo: e.rollNo, name: e.studentName }));
      const scores = rows.map((r) => r.score);
      return {
        quiz: quiz.title, quizNumber: quiz.quizNumber, outOf: total, attempts: rows.length, enrolled: enrollments.length,
        average: scores.length ? Math.round((scores.reduce((s, x) => s + x, 0) / scores.length) * 10) / 10 : null,
        results: rows, notAttempted: missing,
      };
    },
  },
  {
    name: "list_assignments",
    description: "List assignments (deadline, marks, number of submissions), optionally for one class.",
    inputSchema: S({ class_id: str("Optional class id") }),
    annotations: { readOnlyHint: true, title: "List assignments" },
    run: async (ctx, a) => {
      const where = a.class_id ? [["classId", (await getClass(ctx, a.class_id)).id], ...mine(ctx)] : mine(ctx);
      const [rows, subs, classes] = await Promise.all([
        fsQuery(ctx.token, "assignments", where),
        fsQuery(ctx.token, "assignmentSubmissions", where, { limit: 5000 }),
        fsQuery(ctx.token, "classes", mine(ctx)),
      ]);
      const names = Object.fromEntries(classes.map((c) => [c.id, classLabel(c)]));
      return rows.map((x) => ({
        id: x.id, class: names[x.classId] || x.classId, classId: x.classId, assignmentNumber: x.assignmentNumber,
        title: x.title, totalMarks: x.totalMarks || 20, deadline: pkTime(x.deadline),
        submissions: subs.filter((s) => s.assignmentId === x.id).length,
        graded: subs.filter((s) => s.assignmentId === x.id && s.grade !== undefined && s.grade !== null).length,
      })).sort((p, q) => String(p.class).localeCompare(String(q.class)) || Number(p.assignmentNumber) - Number(q.assignmentNumber));
    },
  },
  {
    name: "create_assignment",
    description: "Create an assignment for a class. Students see it at once in the portal and app.",
    inputSchema: S({
      class_id: str("Class id"),
      assignment_number: num("Assignment number, e.g. 2"),
      title: str("Title"),
      description: str("Instructions for students"),
      total_marks: num("Total marks (default 20)"),
      deadline: str("Deadline, e.g. 2026-12-20 or 2026-12-20 23:59 (Pakistan time). A date alone means 23:59 that day."),
      model_answer: str("Optional model answer / rubric for AI-assisted marking (teacher only, never shown to students)"),
    }, ["class_id", "assignment_number", "title", "deadline"]),
    annotations: { title: "Create assignment" },
    run: async (ctx, a) => {
      const c = await getClass(ctx, need(a, "class_id"));
      const assignmentNumber = Number(need(a, "assignment_number"));
      if (!Number.isInteger(assignmentNumber) || assignmentNumber < 1) throw bad("assignment_number must be a whole number of 1 or more.");
      const existing = (await fsQuery(ctx.token, "assignments", [["classId", c.id], ...mine(ctx)]))
        .find((x) => Number(x.assignmentNumber) === assignmentNumber);
      if (existing) throw bad(`Assignment ${assignmentNumber} already exists in ${classLabel(c)} (id ${existing.id}). Use update_assignment to change it.`);
      const now = new Date();
      const data = {
        teacherId: c.teacherId,
        classId: c.id,
        assignmentNumber,
        title: String(need(a, "title")).trim(),
        description: String(a.description || "").trim(),
        totalMarks: Math.max(1, Number(a.total_marks) || 20),
        deadline: toIso(need(a, "deadline")),
        createdAt: now,
      };
      const id = await fsCreate(ctx.token, "assignments", data);
      if (a.model_answer && String(a.model_answer).trim()) {
        await fsSet(ctx.token, `assignmentKeys/${encodeURIComponent(id)}`, {
          teacherId: c.teacherId, assignmentId: id, modelAnswer: String(a.model_answer).trim(), updatedAt: now,
        });
      }
      return { created: true, assignmentId: id, class: classLabel(c), assignmentNumber, title: data.title, totalMarks: data.totalMarks, deadline: pkTime(data.deadline) };
    },
  },
  {
    name: "update_assignment",
    description: "Change an assignment's title, instructions, total marks, deadline or model answer.",
    inputSchema: S({
      assignment_id: str("Assignment id from list_assignments"),
      title: str("New title"),
      description: str("New instructions"),
      total_marks: num("New total marks"),
      deadline: str("New deadline (Pakistan time)"),
      model_answer: str("New model answer / rubric (teacher only)"),
    }, ["assignment_id"]),
    annotations: { title: "Update assignment" },
    run: async (ctx, a) => {
      const x = await getOwned(ctx, "assignments", need(a, "assignment_id"), "Assignment");
      const u = {};
      if (a.title) u.title = String(a.title).trim();
      if (a.description !== undefined) u.description = String(a.description).trim();
      if (a.total_marks !== undefined) u.totalMarks = Math.max(1, Number(a.total_marks) || 20);
      if (a.deadline) u.deadline = toIso(a.deadline);
      const changed = Object.keys(u);
      if (changed.length) await fsUpdate(ctx.token, `assignments/${encodeURIComponent(x.id)}`, u);
      if (a.model_answer !== undefined) {
        await fsSet(ctx.token, `assignmentKeys/${encodeURIComponent(x.id)}`, {
          teacherId: x.teacherId, assignmentId: x.id, modelAnswer: String(a.model_answer).trim(), updatedAt: new Date(),
        });
        changed.push("modelAnswer");
      }
      if (!changed.length) throw bad("Nothing to change.");
      return { assignmentId: x.id, title: u.title || x.title, changed, deadline: pkTime(u.deadline || x.deadline) };
    },
  },
  {
    name: "list_submissions",
    description: "Submissions for an assignment: student, time, file link, AI provisional mark, AI-writing estimate, final mark and feedback; plus who has not submitted.",
    inputSchema: S({ assignment_id: str("Assignment id") }, ["assignment_id"]),
    annotations: { readOnlyHint: true, title: "List submissions" },
    run: async (ctx, a, base) => {
      const x = await getOwned(ctx, "assignments", need(a, "assignment_id"), "Assignment");
      const [subs, enrollments] = await Promise.all([
        fsQuery(ctx.token, "assignmentSubmissions", [["assignmentId", x.id], ...mine(ctx)], { limit: 1000 }),
        fsQuery(ctx.token, "enrollments", [["classId", x.classId], ...mine(ctx)], { limit: 1000 }),
      ]);
      const done = new Set(subs.map((s) => String(s.studentRollNo || "").trim().toLowerCase()));
      return {
        assignment: x.title, totalMarks: x.totalMarks || 20, deadline: pkTime(x.deadline),
        submissions: subs.map((s) => ({
          submissionId: s.id, rollNo: s.studentRollNo, name: s.studentName, submitted: pkTime(s.submittedAt),
          late: x.deadline && s.submittedAt ? new Date(s.submittedAt) > new Date(x.deadline) : false,
          file: s.fileUrl || (s.fileId ? `${base}/file.html?id=${encodeURIComponent(s.fileId)}&name=${encodeURIComponent(s.fileName || "download")}` : ""),
          aiProvisionalMark: s.aiMarks ?? null, aiFeedback: s.aiFeedback || "",
          aiWritingPercent: s.aiWritingPercent ?? null,
          finalMark: s.grade ?? null, feedback: s.feedback || "", status: s.status || "submitted",
        })).sort((p, q) => String(p.rollNo).localeCompare(String(q.rollNo))),
        notSubmitted: enrollments.filter((e) => !done.has(String(e.rollNo || "").trim().toLowerCase())).map((e) => ({ rollNo: e.rollNo, name: e.studentName })),
      };
    },
  },
  {
    name: "grade_submission",
    description: "Give the final mark and feedback for one assignment submission (students see it).",
    inputSchema: S({
      submission_id: str("Submission id from list_submissions"),
      mark: num("Final mark"),
      feedback: str("Feedback for the student"),
    }, ["submission_id", "mark"]),
    annotations: { title: "Grade submission" },
    run: async (ctx, a) => {
      const s = await getOwned(ctx, "assignmentSubmissions", need(a, "submission_id"), "Submission");
      const x = await fsGet(ctx.token, `assignments/${encodeURIComponent(s.assignmentId)}`);
      const total = Number(x?.totalMarks) || 100;
      const mark = Number(a.mark);
      if (!Number.isFinite(mark) || mark < 0 || mark > total) throw bad(`Mark must be between 0 and ${total}.`);
      await fsUpdate(ctx.token, `assignmentSubmissions/${encodeURIComponent(s.id)}`, {
        grade: mark, feedback: String(a.feedback || ""), status: "reviewed", reviewedAt: new Date(),
      });
      return { graded: true, student: `${s.studentName} (${s.studentRollNo})`, mark, outOf: total };
    },
  },
  {
    name: "add_lecture",
    description: "Add a lecture entry to a class (title, date, optional video/slides link). Files are uploaded from the portal.",
    inputSchema: S({
      class_id: str("Class id"),
      title: str("Lecture title"),
      date: str("Lecture date YYYY-MM-DD"),
      link: str("Optional video or slides link"),
    }, ["class_id", "title", "date"]),
    annotations: { title: "Add lecture" },
    run: async (ctx, a) => {
      const c = await getClass(ctx, need(a, "class_id"));
      const lectures = await fsQuery(ctx.token, "lectures", [["classId", c.id], ...mine(ctx)]);
      const lectureNumber = lectures.reduce((m, l) => Math.max(m, Number(l.lectureNumber || 0)), 0) + 1;
      const link = String(a.link || "").trim();
      if (link && !/^https?:\/\//i.test(link)) throw bad("link must start with http:// or https://");
      const id = await fsCreate(ctx.token, "lectures", {
        teacherId: c.teacherId, classId: c.id, lectureNumber, title: String(need(a, "title")).trim(),
        date: toDay(need(a, "date")), videoLink: link, files: [], createdAt: new Date(),
      });
      return { created: true, lectureId: id, class: classLabel(c), lectureNumber };
    },
  },
  {
    name: "post_announcement",
    description: "Post an announcement to a class. Students see it in the portal and app.",
    inputSchema: S({ class_id: str("Class id"), title: str("Title"), body: str("Message") }, ["class_id", "title", "body"]),
    annotations: { title: "Post announcement" },
    run: async (ctx, a) => {
      const c = await getClass(ctx, need(a, "class_id"));
      const id = await fsCreate(ctx.token, "discussionThreads", {
        classId: c.id, title: String(need(a, "title")).trim(), body: String(need(a, "body")).trim(),
        isAnnouncement: true, teacherId: c.teacherId, createdByRole: ctx.role === "admin" ? "admin" : "teacher",
        createdByName: ctx.name, createdAt: new Date(),
      });
      return { posted: true, announcementId: id, class: classLabel(c) };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// ---------- JSON-RPC ----------
async function authenticate(req) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const sealed = token ? unseal(token, "access") : null;
  if (!sealed) throw new HttpError(401, "Sign in required.");
  const { idToken, uid } = await idTokenFromRefresh(sealed.rt);
  const profile = await staffProfile(idToken, uid);
  return { ...profile, token: idToken };
}

async function handleMessage(msg, ctx, base) {
  const { id, method, params = {} } = msg || {};
  const isNotification = id === undefined || id === null;
  const ok = (result) => (isNotification ? null : { jsonrpc: "2.0", id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: "2.0", id, error: { code, message } });

  if (!msg || msg.jsonrpc !== "2.0" || typeof method !== "string") return fail(-32600, "Invalid request");
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "university-lms", title: "University LMS", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
    case "tools/call": {
      const tool = TOOL_MAP.get(params.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        const result = await tool.run(ctx, params.arguments || {}, base);
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 1) }] });
      } catch (err) {
        if (err instanceof HttpError && err.status === 401) throw err;
        return ok({ content: [{ type: "text", text: `Error: ${err.message || "failed"}` }], isError: true });
      }
    }
    case "resources/list":
      return ok({ resources: [] });
    case "prompts/list":
      return ok({ prompts: [] });
    default:
      if (method.startsWith("notifications/")) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

export default async function handler(req, res) {
  cors(res);
  const base = baseUrl(req);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    return res.end();
  }
  const unauthorized = (message) => {
    res.statusCode = 401;
    res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "invalid_token", error_description: message }));
  };
  let ctx;
  try {
    ctx = await authenticate(req);
  } catch (err) {
    if (err instanceof HttpError && err.status === 403) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ error: "insufficient_scope", error_description: err.message }));
    }
    return unauthorized(err.message || "Sign in required.");
  }
  let body;
  try {
    const raw = await readBody(req);
    body = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
  }
  try {
    const messages = Array.isArray(body) ? body : [body];
    const replies = (await Promise.all(messages.map((m) => handleMessage(m, ctx, base)))).filter(Boolean);
    if (!replies.length) {
      res.statusCode = 202;
      return res.end();
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    return res.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) return unauthorized(err.message);
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32603, message: err.message || "Internal error" } }));
  }
}
