import { requireStaffRole, logoutStaff, provisionStudentAccount, studentIdFromRoll } from "./auth.js";
import { parseCSV, qs, qsa, fmtDate, escapeHtml, studentKey, formatFileSize, withLectureSequence } from "./utils.js";
import {
  auth,
  db,
  storage,
  serverTimestamp,
  collection,
  addDoc,
  setDoc,
  getDoc,
  getDocs,
  updateDoc,
  deleteDoc,
  writeBatch,
  doc,
  query,
  where,
  ref,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
} from "./firebase.js";
import { uploadFileToFirestore, fileHref, loadFilePayload } from "./fileStore.js";
import { watchLive } from "./live.js";
import { carriesAnswers, splitAnswers, withAnswers, sameMarking, countAnswers, LOCK_OLD_QUIZZES_FROM } from "./quiz-key.js";
import { attemptTotals, attemptStatus, attemptReviewHtml, attemptSummaryHtml, questionStats, formatDuration, submitReasonLabel, plainText, overLimitNote } from "./quiz-review.js";
import { notify, confirmDialog } from "./ui.js";
import { serverNow, syncServerClock, quizEndMs, quizPhase, questionSeconds, mcqSecondsOf, sqSecondsOf, withQuestionTimes, withoutCommonTimes, formatSeconds, questionTimesText, formatLeft, formatEnd } from "./quiz-time.js";

const state = {
  me: null,
  classes: [],
  lectures: [],
  quizzes: [],
  quizDrafts: [],
  assignments: [],
  evalStats: [],
  announcements: [],
  quizQuestions: [],
  activeQuestionIndex: 0,
  draftTimer: null,
  draftDirty: false,
  lastDraftHash: "",
  quizAttemptsReview: [],
  quizAnalyticsRows: [],
  analyticsClassFilter: "",
  reviewClassFilter: "",
  analyticsQuizFilter: "",
  reviewQuizFilter: "",
  assignmentClassFilter: "",
  assignmentNumberFilter: "",
  evaluationClassFilter: "",
  lastEnrollCredentials: [],
  helpingMaterials: [],
  helpingLoadError: "",
  aiReviews: {},
  assignmentKeys: {},
  quizLibClass: "",
  quizLibItem: "",
  aiReviewsError: "",
  enrollments: [],
  submissions: [],
  evaluations: [],
  attemptOpen: new Set(),
  markDrafts: new Map(), // marks typed but not saved yet, kept when the list is redrawn
  attemptSearch: "",
};

// Attach a handler only once per element: lists are redrawn often and wiring runs after each redraw.
const wiredOnce = new WeakMap();
function fresh(selector) {
  return qsa(selector).filter((el) => {
    let done = wiredOnce.get(el);
    if (!done) { done = new Set(); wiredOnce.set(el, done); }
    if (done.has(selector)) return false;
    done.add(selector);
    return true;
  });
}

async function fetchMine(name, ...extra) {
  const snap = await getDocs(query(collection(db, name), where("teacherId", "==", state.me.uid), ...extra));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// The correct answers of saved quizzes are in quizKeys, which students cannot read. Everything else on this page
// works with whole quizzes, so the two are put together here and taken apart again in saveQuiz().
async function fetchQuizzes() {
  const [quizzes, keys] = await Promise.all([
    fetchMine("quizzes"),
    fetchMine("quizKeys").catch((err) => { console.warn("Answer keys could not be loaded", err); return []; }),
  ]);
  const keyOf = new Map(keys.map((k) => [k.id, k]));
  state.quizKeyIds = new Set(keyOf.keys());
  state.unlockedQuizIds = new Set(Date.now() < LOCK_OLD_QUIZZES_FROM ? [] : quizzes.filter((q) => carriesAnswers(q.questions)).map((q) => q.id));
  return quizzes.map((q) => withAnswers(q, keyOf.get(q.id)));
}

// Saves a quiz (new when quizId is empty) and its answer key in one step, so one can never be there without the other.
async function saveQuiz(quizId, payload) {
  const quizRef = quizId ? doc(db, "quizzes", quizId) : doc(collection(db, "quizzes"));
  const { questions, answers } = splitAnswers(withQuestionTimes(payload.questions, payload));
  const batch = writeBatch(db);
  if (quizId) batch.update(quizRef, { ...payload, questions });
  else batch.set(quizRef, { ...payload, questions, createdAt: serverTimestamp() });
  batch.set(doc(db, "quizKeys", quizRef.id), {
    teacherId: state.me.uid,
    classId: payload.classId,
    answers,
    updatedAt: serverTimestamp(),
    ...(state.quizKeyIds?.has(quizRef.id) ? {} : { sealedAt: serverTimestamp() }),
  }, { merge: true });
  await batch.commit();
  return quizRef.id;
}

// The MCQ marks saved on the attempt; an attempt sent a moment ago may not have them yet, then they are counted here.
const savedMcqScore = (quiz, attempt) => Number(attempt.mcqScore ?? attempt.score ?? (quiz ? attemptTotals(quiz, attempt).mcq : 0));

async function deleteQuizAndKey(quizId) {
  await deleteDoc(doc(db, "quizzes", quizId));
  if (state.quizKeyIds?.has(quizId)) await deleteDoc(doc(db, "quizKeys", quizId));
}

// Asks the server (api/quiz-mark.js) to mark what is not marked yet: attempts of students who closed the page
// right after sending, attempts after the answer key was corrected, and quizzes saved the old way.
const marksAskedFor = new Map();
async function requestMissingMarks() {
  const settled = Date.now() / 1000 - 30; // a student's own page asks first
  for (const quiz of state.quizzes) {
    if (quiz.keyMissing) continue;
    const open = state.quizAttemptsReview.filter((a) => a.quizId === quiz.id && Number(a.submittedAt?.seconds || 0) < settled
      && !sameMarking(a.marking, countAnswers(quiz.questions, a.answers)));
    if (!open.length && !state.unlockedQuizIds.has(quiz.id)) continue;
    const ask = `${state.unlockedQuizIds.has(quiz.id)} ${quiz.updatedAt?.seconds} ${open.map((a) => a.id).sort().join()}`;
    if (marksAskedFor.get(quiz.id) === ask) continue; // asked already: an attempt above the limit stays unmarked
    marksAskedFor.set(quiz.id, ask);
    try {
      const token = await auth.currentUser?.getIdToken();
      const res = await fetch("/api/quiz-mark", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ quizId: quiz.id }),
      });
      if (!res.ok) console.warn("Marking on the server failed", quiz.id, res.status);
    } catch (err) {
      console.warn("Marking on the server failed", quiz.id, err);
    }
  }
}

const bySubmittedDesc = (a, b) => (b.submittedAt?.seconds || 0) - (a.submittedAt?.seconds || 0);
const byRoll = (a, b) => String(a.rollNo || a.studentRollNo || "").localeCompare(String(b.rollNo || b.studentRollNo || ""), undefined, { numeric: true });

const MAX_LECTURE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_HELPING_FILE_BYTES = 15 * 1024 * 1024;
const HELPING_FILE_HINT = "Any file type is allowed. Maximum 15MB per file.";
const SMALL_LECTURE_FILE_BYTES = 256 * 1024;
const MEDIUM_LECTURE_FILE_BYTES = 1024 * 1024;

function lectureUploadIdleTimeout(file) {
  const size = Number(file?.size || 0);
  if (size <= SMALL_LECTURE_FILE_BYTES) return 6000;
  if (size <= MEDIUM_LECTURE_FILE_BYTES) return 10000;
  return 30000;
}

function normalizeMcqKey(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n)) return 1;
  if (n >= 1 && n <= 4) return n;
  if (n >= 0 && n <= 3) return n + 1;
  return 1;
}

function normalizeQuestion(raw = {}) {
  const type = raw.type === "theory" ? "theory" : "mcq";
  const parsedMarks = Number(raw.maxMarks);
  const maxMarks = type === "mcq" ? 1 : (Number.isFinite(parsedMarks) && parsedMarks > 0 ? parsedMarks : 5);
  return {
    type,
    promptHtml: raw.promptHtml || raw.text || "",
    options: Array.isArray(raw.options) ? raw.options.slice(0, 4).concat(["", "", "", ""]).slice(0, 4) : ["", "", "", ""],
    correctIndex: normalizeMcqKey(raw.correctIndex),
    theoryAnswer: raw.theoryAnswer || "",
    imageDataUrl: raw.imageDataUrl || "",
    imageName: raw.imageName || "",
    questionTimeSec: Number(raw.questionTimeSec || 0),
    maxMarks,
  };
}

function buildQuizPayload() {
  return {
    teacherId: state.me.uid,
    classId: qs("#quizClassId").value,
    quizNumber: Number(qs("#quizNumber").value),
    title: qs("#quizTitle").value.trim(),
    durationMin: Number(qs("#quizDuration").value || 1),
    attemptLimit: Number(qs("#quizAttemptLimit").value || 1),
    antiCheatEnabled: !!qs("#quizAntiCheat").checked,
    antiCheatLimit: Math.max(1, Math.min(10, Number(qs("#quizAntiCheatLimit")?.value || 3))),
    ...chosenTimes(),
    questions: state.quizQuestions.map(normalizeQuestion),
  };
}

// ---- Time of the questions: one box for all MCQs and one for all short questions.
const chosenTimes = () => ({
  mcqTimeSec: mcqSecondsOf({ mcqTimeSec: qs("#quizMcqSeconds").value }),
  sqTimeSec: sqSecondsOf({ sqTimeSec: qs("#quizSqSeconds").value }),
});

// Puts the times and questions of a saved quiz or draft into the form.
function openTimesAndQuestions(saved) {
  const questions = (saved.questions || []).map(normalizeQuestion);
  // A quiz from before these boxes: when all its questions of a type have the same time, that is the time for all.
  const same = (theory) => {
    const own = [...new Set(questions.filter((q) => (q.type === "theory") === theory).map((q) => q.questionTimeSec))];
    return own.length === 1 ? own[0] : 0;
  };
  const times = { mcqTimeSec: mcqSecondsOf({ mcqTimeSec: saved.mcqTimeSec ?? same(false) }), sqTimeSec: sqSecondsOf({ sqTimeSec: saved.sqTimeSec ?? same(true) }) };
  qs("#quizMcqSeconds").value = times.mcqTimeSec;
  qs("#quizSqSeconds").value = times.sqTimeSec;
  state.quizQuestions = withoutCommonTimes(questions, times);
}

// How long the questions take together, next to the time of the whole quiz.
function timeNeeded(questions, times) {
  const secs = questions.map((q) => questionSeconds(q, times));
  const minutes = Math.ceil(secs.reduce((a, b) => a + b, 0) / 60);
  return { minutes, open: questions.filter((q, i) => !secs[i]).length };
}

function paintQuizTimes() {
  const times = chosenTimes();
  qsa("[data-time-for]").forEach((group) => {
    const now = group.dataset.timeFor === "quizMcqSeconds" ? times.mcqTimeSec : times.sqTimeSec;
    group.querySelectorAll("[data-secs]").forEach((b) => {
      b.classList.toggle("is-on", Number(b.dataset.secs) === now);
      b.setAttribute("aria-pressed", String(Number(b.dataset.secs) === now));
    });
  });
  const { minutes, open } = timeNeeded(state.quizQuestions, times);
  const lasts = Number(qs("#quizDuration").value || 0);
  const short = lasts > 0 && minutes > lasts;
  const different = state.quizQuestions.filter((q) => q.questionTimeSec && questionSeconds(q, times) !== questionSeconds({ type: q.type }, times)).length;
  const hint = qs("#quizTimeHint");
  hint.classList.toggle("bad", short);
  hint.textContent = `Every MCQ gets ${formatSeconds(times.mcqTimeSec)}. ${times.sqTimeSec ? `Every short question gets ${formatSeconds(times.sqTimeSec)}.` : "Short questions have no timer of their own."}`
    + (different ? ` ${different} question${different === 1 ? " has" : "s have"} a different time.` : "")
    + (minutes ? ` All questions together can take ${minutes} minute${minutes === 1 ? "" : "s"}${open ? ` plus the time for ${open} short question${open === 1 ? "" : "s"}` : ""}.` : "")
    + (short ? ` The quiz lasts only ${lasts} minute${lasts === 1 ? "" : "s"}, so give it a longer duration.` : "");
}

// The chosen time is for all questions of that type, also for one that had another time before.
function applyTimeToAll(theory) {
  state.quizQuestions.forEach((q) => { if ((q.type === "theory") === theory) q.questionTimeSec = 0; });
  paintQuizTimes();
  const own = qs("#currentQuestionTimer");
  const current = state.quizQuestions[state.activeQuestionIndex];
  if (own && current) { own.value = current.questionTimeSec || ""; own.placeholder = questionSeconds(current, chosenTimes()) || "No timer"; }
  scheduleDraftAutosave();
}

function wireQuizTimes() {
  [["#quizMcqSeconds", false], ["#quizSqSeconds", true]].forEach(([id, theory]) => {
    qs(id).addEventListener("input", () => applyTimeToAll(theory));
    qs(id).addEventListener("change", () => { // show the time that is really used, also after an empty or too small number
      const times = chosenTimes();
      qs(id).value = theory ? times.sqTimeSec : times.mcqTimeSec;
    });
  });
  qsa("[data-time-for] [data-secs]").forEach((btn) => btn.addEventListener("click", () => {
    const box = qs(`#${btn.closest("[data-time-for]").dataset.timeFor}`);
    box.value = btn.dataset.secs;
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }));
  qs("#quizDuration").addEventListener("input", paintQuizTimes);
  paintQuizTimes();
}

function setDraftStatus(text) {
  // Shown under the quiz setup and again next to the Save / Publish buttons.
  qsa(".quiz-draft-status").forEach((el) => { el.textContent = text; });
}

function draftPayloadHash(payload) {
  return JSON.stringify({
    classId: payload.classId,
    quizNumber: payload.quizNumber,
    title: payload.title,
    durationMin: payload.durationMin,
    attemptLimit: payload.attemptLimit,
    antiCheatEnabled: payload.antiCheatEnabled,
    antiCheatLimit: payload.antiCheatLimit,
    mcqTimeSec: payload.mcqTimeSec,
    sqTimeSec: payload.sqTimeSec,
    questions: payload.questions,
  });
}

function markDraftDirty() {
  state.draftDirty = true;
  setDraftStatus("Draft has unsaved changes.");
}

function renderQuizBuilderStats() {
  const total = state.quizQuestions.length;
  const mcq = state.quizQuestions.filter((q) => q.type === "mcq").length;
  const theory = total - mcq;
  const active = total ? state.activeQuestionIndex + 1 : 0;
  qs("#quizBuilderStats").innerHTML = `
    <span class="chip chip-blue">Questions: ${total}</span>
    <span class="chip chip-green">MCQ: ${mcq}</span>
    <span class="chip chip-amber">Theory: ${theory}</span>
    <span class="chip chip-slate">Editing: ${active}/${Math.max(total, 1)}</span>
  `;
}

function setClassEnrollMsg(text) {
  const el = qs("#classEnrollMsg");
  if (el) el.textContent = text;
}

function setLectureUploadMsg(text, tone = "") {
  const el = qs("#lectureUploadMsg");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("ok", tone === "ok");
  el.classList.toggle("bad", tone === "danger");
}

function promiseWithTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out. A backup upload will be tried.`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function safeStorageFileName(name) {
  return String(name || "lecture-file").replace(/[^a-zA-Z0-9._-]/g, "_");
}

function uploadLectureFileToStorage(storageRef, file, onProgress) {
  const task = uploadBytesResumable(storageRef, file);
  const idleTimeoutMs = lectureUploadIdleTimeout(file);
  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    let lastBytesTransferred = 0;
    const armTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        task.cancel();
        reject(new Error(`Firebase Storage made no progress for ${Math.round(idleTimeoutMs / 1000)} seconds.`));
      }, idleTimeoutMs);
    };
    armTimeout();
    task.on(
      "state_changed",
      (snapshot) => {
        const bytesTransferred = Number(snapshot.bytesTransferred || 0);
        if (bytesTransferred > lastBytesTransferred) {
          lastBytesTransferred = bytesTransferred;
          armTimeout();
        }
        const total = Number(snapshot.totalBytes || file.size || 1);
        const percent = Math.min(100, Math.round((bytesTransferred / total) * 100));
        onProgress?.(percent);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(task.snapshot);
      }
    );
  });
}

function uploadErrorText(error) {
  return String(error?.message || error?.code || "Unknown upload error").replace(/^FirebaseError:\s*/i, "");
}

function nextLectureNumber(classId, excludeLectureId = "") {
  const numbers = state.lectures
    .filter((lecture) => lecture.classId === classId && lecture.id !== excludeLectureId)
    .map((lecture) => Number(lecture.lectureNumber || lecture.displayLectureNumber || 0))
    .filter((value) => Number.isInteger(value) && value > 0);
  return (numbers.length ? Math.max(...numbers) : 0) + 1;
}

function updateLectureFileSummary() {
  const files = Array.from(qs("#lectureFiles")?.files || []);
  const summary = qs("#lectureFileSummary");
  if (!summary) return;
  if (!files.length) {
    summary.textContent = "Any file type is allowed. Maximum 10MB per file.";
    summary.classList.remove("bad");
    return;
  }
  const oversized = files.filter((file) => file.size > MAX_LECTURE_FILE_BYTES);
  summary.textContent = files.map((file) => `${file.name} (${formatFileSize(file.size)})`).join(" • ");
  summary.classList.toggle("bad", oversized.length > 0);
}

function setHelpingUploadMsg(text, tone = "") {
  const el = qs("#helpingUploadMsg");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("ok", tone === "ok");
  el.classList.toggle("bad", tone === "danger");
}

function updateHelpingFileSummary() {
  const files = Array.from(qs("#helpingFiles")?.files || []);
  const summary = qs("#helpingFileSummary");
  if (!summary) return;
  if (!files.length) {
    summary.textContent = HELPING_FILE_HINT;
    summary.classList.remove("bad");
    return;
  }
  const oversized = files.filter((file) => file.size > MAX_HELPING_FILE_BYTES);
  summary.textContent = files.map((file) => `${file.name} (${formatFileSize(file.size)})`).join(" • ");
  summary.classList.toggle("bad", oversized.length > 0);
}

function escapeCsvCell(value) {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

function classNameById(classId) {
  return state.classes.find((c) => c.id === classId)?.name || classId;
}

function timestampToText(ts) {
  return ts ? fmtDate(ts) : "-";
}

function effectiveQuizAttemptCount(attempts = []) {
  return attempts.filter((a) => !a.unlockedAt).length;
}

function canUnlockAttempt(attempt, quiz) {
  if (!attempt || attempt.unlockedAt) return false;
  const quizAttempts = state.quizAttemptsReview.filter((a) => a.quizId === attempt.quizId && a.studentKey === attempt.studentKey);
  return !!attempt.locked || effectiveQuizAttemptCount(quizAttempts) >= Number(quiz?.attemptLimit || 1);
}

function quizHasTheoryQuestions(quiz) {
  return !!(quiz?.questions || []).some((q) => q.type === "theory");
}

function canExportQuizResults(quizId, classId = "") {
  const quiz = state.quizzes.find((q) => q.id === quizId);
  if (!quiz) return false;
  if (!quizHasTheoryQuestions(quiz)) return true;
  const attempts = state.quizAttemptsReview.filter((a) => a.quizId === quizId && (!classId || a.classId === classId));
  if (!attempts.length) return true;
  return attempts.every((a) => !a.theoryPending);
}

const STOPWORDS = new Set(["a","an","the","is","are","was","were","be","been","being","to","of","in","on","at","for","and","or","but","with","as","by","it","this","that","these","those","its","from","into","than","then","so","such","if","not","no","do","does","did","has","have","had","can","could","should","would","will","shall","may","might","also","there","their","they","them","i","we","you","he","she"]);

function tokenizeAnswer(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !STOPWORDS.has(w));
}

function answerSimilarityScore(studentAnswer, referenceAnswer) {
  const refTokens = tokenizeAnswer(referenceAnswer);
  if (!refTokens.length) return null;
  const studentTokens = new Set(tokenizeAnswer(studentAnswer));
  if (!studentTokens.size) return 0;
  const refSet = new Set(refTokens);
  let overlap = 0;
  for (const w of refSet) if (studentTokens.has(w)) overlap++;
  return overlap / refSet.size;
}

function aiGradeTheoryQuestions(attempt, quiz) {
  const theoryQuestions = (quiz?.questions || []).map((q, i) => ({ q, i })).filter((x) => x.q.type === "theory");
  const marks = {};
  for (const { q, i } of theoryQuestions) {
    const ans = String(attempt.answers?.[i] || "").trim();
    const max = Number(q.maxMarks || 5);
    const score = answerSimilarityScore(ans, q.theoryAnswer);
    if (score === null) continue;
    marks[i] = Math.round(score * max * 2) / 2;
  }
  return marks;
}

function downloadCsvFile(lines, filename) {
  const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(link.href);
}

function sanitizeFileName(value, fallback = "file") {
  const clean = String(value || fallback)
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ");
  return clean || fallback;
}

function dataUrlToUint8Array(dataUrl) {
  const [, body = ""] = String(dataUrl || "").split(",", 2);
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosDate, dosTime };
}

function u16(value) {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function u32(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

function makeZipBlob(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosDate, dosTime } = dosDateTime();

  files.forEach((file) => {
    const nameBytes = encoder.encode(file.name);
    const data = file.bytes;
    const crc = crc32(data);
    const localHeader = [
      u32(0x04034b50), u16(20), u16(0), u16(0), u16(dosTime), u16(dosDate),
      u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0), nameBytes,
    ];
    const localSize = localHeader.reduce((sum, part) => sum + part.length, 0) + data.length;
    localParts.push(...localHeader, data);

    centralParts.push(
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(dosTime), u16(dosDate),
      u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), nameBytes,
    );
    offset += localSize;
  });

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const endRecord = [
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(centralSize), u32(offset), u16(0),
  ];
  return new Blob([...localParts, ...centralParts, ...endRecord], { type: "application/zip" });
}

async function loadSubmissionFileBytes(submission) {
  if (submission.fileId) {
    const { dataUrl } = await loadFilePayload(submission.fileId);
    return dataUrlToUint8Array(dataUrl);
  }
  if (submission.fileUrl) {
    const response = await fetch(submission.fileUrl);
    if (!response.ok) throw new Error(`Could not download ${submission.fileName || "file"}.`);
    return new Uint8Array(await response.arrayBuffer());
  }
  throw new Error(`No downloadable file found for ${submission.studentName || "student"}.`);
}

function triggerBlobDownload(blob, filename) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(link.href);
}

function exportQuizAttemptsCsv({ classId = "", quizId = "" } = {}) {
  const attempts = state.quizAttemptsReview
    .filter((a) => (!classId || a.classId === classId) && (!quizId || a.quizId === quizId))
    .sort((a, b) => (b.submittedAt?.seconds || 0) - (a.submittedAt?.seconds || 0));
  if (!attempts.length) {
    notify("No quiz submissions found for export.");
    return;
  }

  const quizzes = new Map(state.quizzes.map((q) => [q.id, q]));
  const pendingTheory = attempts.filter((a) => {
    const quiz = quizzes.get(a.quizId);
    return quizHasTheoryQuestions(quiz) && a.theoryPending;
  });
  if (pendingTheory.length) {
    notify("Theory grading is pending for some submissions. Export after all theory marks are saved.");
    return;
  }

  const lines = [
    "className,quizTitle,quizNumber,studentName,studentRollNo,attemptNo,submittedAt,mcqScore,theoryScore,finalScore,totalPossible,theoryPending,percent,correct,wrong,notAnswered,timeTaken,antiCheatWarnings,status,howSubmitted,timeAwayFromQuiz",
    ...attempts.map((a) => {
      const quiz = quizzes.get(a.quizId);
      const className = classNameById(a.classId);
      return [
        escapeCsvCell(className),
        escapeCsvCell(quiz?.title || a.quizId),
        escapeCsvCell(quiz?.quizNumber ?? ""),
        escapeCsvCell(a.studentName || ""),
        escapeCsvCell(a.studentRollNo || ""),
        escapeCsvCell(a.attemptNo ?? ""),
        escapeCsvCell(timestampToText(a.submittedAt)),
        escapeCsvCell(savedMcqScore(quiz, a)),
        escapeCsvCell(Number(a.theoryScore || 0)),
        escapeCsvCell(Number(a.finalScore ?? savedMcqScore(quiz, a) + Number(a.theoryScore || 0))),
        escapeCsvCell(Number(a.totalPossible || a.totalGradable || 0)),
        escapeCsvCell(a.theoryPending ? "Yes" : "No"),
        escapeCsvCell(quiz ? attemptTotals(quiz, a).percent : ""),
        escapeCsvCell(quiz ? attemptTotals(quiz, a).correct : ""),
        escapeCsvCell(quiz ? attemptTotals(quiz, a).wrong : ""),
        escapeCsvCell(quiz ? attemptTotals(quiz, a).skipped : ""),
        escapeCsvCell(formatDuration(a.durationSec) || "not recorded"),
        escapeCsvCell(Number(a.antiCheatViolationCount ?? a.focusLossCount ?? 0)),
        escapeCsvCell(attemptStatus(a).label),
        escapeCsvCell(submitReasonLabel(a.submitReason) || "not recorded"),
        escapeCsvCell(a.timeAwaySec === undefined ? "not recorded" : (formatDuration(a.timeAwaySec) || "0s")),
      ].join(",");
    }),
  ];

  const stamp = new Date().toISOString().replaceAll(":", "-");
  const classSuffix = classId ? `-${classNameById(classId).replace(/[^a-zA-Z0-9_-]/g, "_")}` : "-all-classes";
  const quizSuffix = quizId ? `-quiz-${(state.quizzes.find((q) => q.id === quizId)?.quizNumber || quizId)}` : "";
  downloadCsvFile(lines, `quiz-results${classSuffix}${quizSuffix}-${stamp}.csv`);
}

function quizFilterLabel(q) {
  return `Quiz ${q.quizNumber ?? "?"}: ${q.title || "Untitled"}`;
}

// ---------- Workspace menus: class -> item ----------
function ensureClassSelection(key) {
  if (!state.classes.some((c) => c.id === state[key])) state[key] = state.classes[0]?.id || "";
  return state[key];
}

function toDateValue(value) {
  if (!value) return null;
  const d = value?.toDate ? value.toDate() : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function shortDate(value) {
  const d = toDateValue(value);
  return d ? d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "-";
}

function classMenuHtml(activeId, attr, metaFor = (c) => c.subject || "") {
  if (!state.classes.length) return "<p class='ws-empty'>No classes yet. Create one under Classes &amp; Enrollment.</p>";
  return `<div class="ws-menu">
    <span class="ws-menu-label">Class</span>
    <div class="class-tabs" role="tablist">${state.classes.map((c) => `<button type="button" role="tab" aria-selected="${c.id === activeId}" class="class-tab${c.id === activeId ? " active" : ""}" data-${attr}="${escapeHtml(c.id)}">
      <span class="class-tab-name">${escapeHtml(c.name || c.id)}</span>
      <span class="class-tab-meta">${escapeHtml(metaFor(c))}</span>
    </button>`).join("")}</div>
  </div>`;
}

function itemMenuHtml(label, items, activeId, attr) {
  if (!items.length) return "";
  return `<div class="ws-menu">
    <span class="ws-menu-label">${escapeHtml(label)}</span>
    <div class="item-tabs" role="tablist">${items.map((it) => `<button type="button" role="tab" aria-selected="${it.id === activeId}" class="item-tab${it.id === activeId ? " active" : ""}" data-${attr}="${escapeHtml(it.id)}">
      <span class="item-tab-top"><span class="item-tab-name">${escapeHtml(it.name)}</span>${it.badge ? `<span class="status-badge tone-${escapeHtml(it.tone || "slate")}">${escapeHtml(it.badge)}</span>` : ""}</span>
      <span class="item-tab-meta">${escapeHtml(it.meta || "")}</span>
    </button>`).join("")}</div>
  </div>`;
}

function statTilesHtml(tiles) {
  return `<div class="stat-tiles">${tiles.map((t) => `<div class="stat-tile${t.tone ? ` tone-${t.tone}` : ""}">
    <span class="stat-value">${escapeHtml(String(t.value))}</span>
    <span class="stat-label">${escapeHtml(t.label)}</span>
  </div>`).join("")}</div>`;
}

function quizMenuItems(quizzes, allLabel) {
  return [{ id: "", name: allLabel, meta: `${quizzes.length} quiz${quizzes.length === 1 ? "" : "zes"}` },
    ...quizzes.map((q) => ({ id: q.id, name: `Quiz ${q.quizNumber ?? "?"}`, meta: q.title || "", badge: q.status === "published" ? "Published" : (q.status || "draft"), tone: q.status === "published" ? "green" : "slate" }))];
}

function renderQuizClassFilterControls() {
  const analyticsClass = ensureClassSelection("analyticsClassFilter");
  const reviewClass = ensureClassSelection("reviewClassFilter");
  const analyticsQuizzes = state.quizzes.filter((q) => q.classId === analyticsClass);
  const reviewQuizzes = state.quizzes.filter((q) => q.classId === reviewClass);
  if (state.analyticsQuizFilter && !analyticsQuizzes.some((q) => q.id === state.analyticsQuizFilter)) state.analyticsQuizFilter = "";
  if (state.reviewQuizFilter && !reviewQuizzes.some((q) => q.id === state.reviewQuizFilter)) state.reviewQuizFilter = "";
  const download = (classId) => `<div class="ws-menu-actions"><button type="button" class="ws-btn" data-download-quiz-class-results="${escapeHtml(classId)}"><i class="bi bi-download" aria-hidden="true"></i> Class results CSV</button></div>`;
  const none = "<p class='ws-empty'>No published quizzes in this class yet.</p>";

  const analyticsEl = qs("#quizAnalyticsClassFilters");
  const reviewEl = qs("#quizAttemptClassFilters");
  if (analyticsEl) {
    analyticsEl.innerHTML = classMenuHtml(analyticsClass, "quiz-analytics-class")
      + (analyticsQuizzes.length ? itemMenuHtml("Quiz", quizMenuItems(analyticsQuizzes, "All quizzes"), state.analyticsQuizFilter, "quiz-analytics-quiz") : none)
      + (analyticsClass ? download(analyticsClass) : "");
  }
  if (reviewEl) {
    reviewEl.innerHTML = classMenuHtml(reviewClass, "quiz-review-class")
      + (reviewQuizzes.length ? itemMenuHtml("Quiz", quizMenuItems(reviewQuizzes, "All quizzes"), state.reviewQuizFilter, "quiz-review-quiz") : none)
      + (reviewClass ? download(reviewClass) : "");
  }
}

function classAssignments(classId) {
  return state.assignments
    .filter((a) => a.classId === classId)
    .sort((a, b) => Number(a.assignmentNumber || 0) - Number(b.assignmentNumber || 0));
}

function renderAssignmentClassFilterControls(submissions = [], enrollments = []) {
  const classId = ensureClassSelection("assignmentClassFilter");
  const list = classAssignments(classId);
  if (!list.some((a) => a.id === state.assignmentNumberFilter)) state.assignmentNumberFilter = list[0]?.id || "";
  const enrolledIn = (cid) => enrollments.filter((e) => e.classId === cid).length;
  const now = Date.now();
  const items = list.map((a) => {
    const subs = submissions.filter((s) => s.assignmentId === a.id);
    const toMark = subs.filter((s) => s.status !== "reviewed").length;
    const due = toDateValue(a.deadline);
    const closed = due && due.getTime() < now;
    return {
      id: a.id,
      name: `Assignment ${a.assignmentNumber}`,
      meta: `Due ${shortDate(a.deadline)} · ${subs.length}/${enrolledIn(classId)} submitted`,
      badge: toMark ? `${toMark} to mark` : (closed ? "Closed" : "Open"),
      tone: toMark ? "amber" : (closed ? "slate" : "green"),
    };
  });
  const el = qs("#assignmentClassFilters");
  if (!el) return;
  el.innerHTML = classMenuHtml(classId, "assignment-class-filter", (c) => `${enrolledIn(c.id)} students · ${classAssignments(c.id).length} assignments`)
    + (classId && !items.length ? "<p class='ws-empty'>No assignments in this class yet. Use New assignment to add one.</p>" : itemMenuHtml("Assignment", items, state.assignmentNumberFilter, "assignment-number-filter"));
}

function renderEvaluationClassFilterControls() {
  const classes = [{ id: "", name: "All Classes" }, ...state.classes.map((c) => ({ id: c.id, name: c.name || c.id }))];
  const html = classes
    .map((row) => `<button type="button" class="filter-chip-btn ${state.evaluationClassFilter === row.id ? "active" : ""}" data-evaluation-class-filter="${row.id}">${escapeHtml(row.name)}</button>`)
    .join("");
  const el = qs("#evaluationClassFilters");
  if (el) el.innerHTML = `<div class="inline-actions filter-chip-wrap">${html}</div>`;
}

function renderEnrollCredentials() {
  const panel = qs("#enrollCredentialsPanel");
  const list = qs("#enrollCredentialsList");
  if (!panel || !list) return;
  if (!state.lastEnrollCredentials.length) {
    panel.classList.add("hidden");
    list.innerHTML = "";
    return;
  }
  panel.classList.remove("hidden");
  list.innerHTML = `<table>
    <thead><tr><th>Class</th><th>Student</th><th>Roll No</th><th>Password</th></tr></thead>
    <tbody>
      ${state.lastEnrollCredentials.map((r) => `<tr>
        <td>${escapeHtml(r.className || "-")}</td>
        <td>${escapeHtml(r.studentName)}</td>
        <td>${escapeHtml(r.rollNo)}</td>
        <td><code>${escapeHtml(r.password)}</code></td>
      </tr>`).join("")}
    </tbody>
  </table>`;
}

function downloadEnrollCredentialsCsv() {
  if (!state.lastEnrollCredentials.length) {
    notify("No generated credentials found.");
    return;
  }
  const lines = [
    "className,studentName,rollNo,password",
    ...state.lastEnrollCredentials.map((r) => [
      escapeCsvCell(r.className || ""),
      escapeCsvCell(r.studentName),
      escapeCsvCell(r.rollNo),
      escapeCsvCell(r.password),
    ].join(",")),
  ];
  const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `student-login-credentials-${Date.now()}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(link.href);
}

function fillClassSelects() {
  const html = ['<option value="">Select class</option>']
    .concat(state.classes.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}${c.subject ? ` - ${escapeHtml(c.subject)}` : ""} (${escapeHtml(c.semester)})</option>`))
    .join("");
  // The lists are rebuilt on every refresh (also the automatic ones after a save or a change on
  // another device), so keep the class that is selected: a form being filled must not lose it.
  const refill = (el, options) => {
    if (!el) return;
    const keep = el.value;
    el.innerHTML = options;
    if (keep && Array.from(el.options).some((o) => o.value === keep)) el.value = keep;
  };
  ["#enrollClassId", "#manualEnrollClassId", "#lectureClassId", "#helpingClassId", "#quizClassId", "#assignmentClassId", "#announcementClassId", "#quizPreviewClass"].forEach((s) => refill(qs(s), html));
  const semesters = Array.from(new Set(state.classes.map((c) => c.semester))).filter(Boolean);
  refill(qs("#quizPreviewSemester"), ['<option value="">Select semester</option>']
    .concat(semesters.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`))
    .join(""));
  renderQuizClassFilterControls();
  renderAssignmentClassFilterControls();
  renderEvaluationClassFilterControls();
}

let refreshSeq = 0;
async function refreshData() {
  const seq = ++refreshSeq;
  const [classes, lectures, quizzes, drafts, assignments, evalStats, threads, enrollments, submissions, attempts, evaluations] = await Promise.all([
    fetchMine("classes"),
    fetchMine("lectures"),
    fetchQuizzes(),
    fetchMine("quizDrafts"),
    fetchMine("assignments"),
    fetchMine("evaluationStats"),
    fetchMine("discussionThreads", where("isAnnouncement", "==", true)),
    fetchMine("enrollments"),
    fetchMine("assignmentSubmissions"),
    fetchMine("quizAttempts"),
    fetchMine("evaluations"),
    loadHelpingMaterials(),
    loadAiReviews(),
    loadAssignmentKeys(),
  ]);
  if (seq !== refreshSeq) return; // a newer refresh has started; let that one draw

  state.classes = classes.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  state.lectures = withLectureSequence(lectures)
    .sort((a, b) => classNameById(a.classId).localeCompare(classNameById(b.classId))
      || Number(a.displayLectureNumber || 0) - Number(b.displayLectureNumber || 0));
  state.quizzes = quizzes.sort((a, b) => (a.quizNumber || 0) - (b.quizNumber || 0));
  state.quizDrafts = drafts.sort((a, b) => (b.updatedAt?.seconds || 0) - (a.updatedAt?.seconds || 0));
  state.assignments = assignments.sort((a, b) => (a.assignmentNumber || 0) - (b.assignmentNumber || 0));
  state.evalStats = evalStats;
  state.announcements = threads.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
  state.enrollments = enrollments;
  state.submissions = submissions;
  state.quizAttemptsReview = attempts.sort(bySubmittedDesc);
  state.evaluations = evaluations;

  fillClassSelects();
  renderClasses();
  renderLectures();
  renderHelpingMaterials();
  renderQuizDrafts();
  renderQuizPreview();
  await renderAssignments(false);
  await renderEvaluationStats(false);
  await renderQuizAttemptReviews(false);
  await renderQuizAnalytics(false);
  renderAnnouncements();
  wireHelpingEvents();
  wireDynamicEvents();
  document.body.classList.remove("is-loading");
  requestMissingMarks();
}

function renderQuizPreview() {
  const classId = qs("#quizPreviewClass")?.value || "";
  const semester = qs("#quizPreviewSemester")?.value || "";
  const classIds = new Set(state.classes
    .filter((c) => (!classId || c.id === classId) && (!semester || c.semester === semester))
    .map((c) => c.id));

  const drafts = state.quizDrafts.filter((d) => classIds.size === 0 || classIds.has(d.classId));
  const archived = state.quizzes.filter((q) => q.status === "archived" && (classIds.size === 0 || classIds.has(q.classId)));

  qs("#quizDraftPreview").innerHTML = drafts.map((d) => `<article class="item">
    <h4>${escapeHtml(d.title || "Untitled")} (Quiz ${d.quizNumber})</h4>
    <p class="meta">${escapeHtml(state.classes.find((c) => c.id === d.classId)?.name || d.classId)} | Questions: ${d.questions?.length || 0}</p>
  </article>`).join("") || "<p>Select class and semester.</p>";

  qs("#archivedQuizzesPreview").innerHTML = archived.map((q) => `<article class="item">
    <h4>${escapeHtml(q.title)} (Quiz ${q.quizNumber})</h4>
    <p class="meta">${escapeHtml(state.classes.find((c) => c.id === q.classId)?.name || q.classId)} | Archived</p>
  </article>`).join("") || "<p>No archived quizzes for selected class/semester.</p>";
}

function renderClasses() {
  qs("#classesList").innerHTML = state.classes
    .map((c) => `<article class="item">
      <h4>${escapeHtml(c.name)}</h4>
      <p class="meta">${escapeHtml(c.subject || "No subject")} | ${escapeHtml(c.semester)} | ${state.enrollments.filter((e) => e.classId === c.id).length} students | ${fmtDate(c.createdAt)}</p>
      <div class="inline-actions">
        <button data-del-class="${c.id}" type="button">Delete Class</button>
      </div>
    </article>`)
    .join("") || "<p>No classes yet.</p>";
}

function renderLectures() {
  qs("#lecturesList").innerHTML = state.lectures
    .map((l) => {
      const klass = state.classes.find((c) => c.id === l.classId);
      const lectureNumber = Number(l.lectureNumber || l.displayLectureNumber || 1);
      const files = (l.files || []).map((f) => `<li>
        <a href="${escapeHtml(fileHref(f))}" target="_blank" rel="noopener">${escapeHtml(f.name)}</a>
        <span class="meta">${escapeHtml(formatFileSize(f.size))}</span>
      </li>`).join("");
      return `<article class="item">
        <h4>Lecture ${lectureNumber}: ${escapeHtml(l.title)}</h4>
        <p class="meta">${escapeHtml(klass?.name || l.classId)} | Date: ${escapeHtml(l.date)}</p>
        ${files ? `<ul class="lecture-file-list">${files}</ul>` : "<p>No files</p>"}
        <p>${l.videoLink ? `<a href="${escapeHtml(l.videoLink)}" target="_blank" rel="noopener">Video Link</a>` : "No video link"}</p>
        <div class="inline-actions">
          <button data-edit-lecture="${l.id}" type="button">Edit</button>
          <button data-del-lecture="${l.id}" type="button">Delete</button>
        </div>
      </article>`;
    })
    .join("") || "<p>No lectures yet.</p>";
}

async function refreshLecturesOnly() {
  const lectureSnap = await getDocs(query(collection(db, "lectures"), where("teacherId", "==", state.me.uid)));
  state.lectures = withLectureSequence(lectureSnap.docs.map((d) => ({ id: d.id, ...d.data() })))
    .sort((a, b) => classNameById(a.classId).localeCompare(classNameById(b.classId))
      || Number(a.displayLectureNumber || 0) - Number(b.displayLectureNumber || 0));
  renderLectures();
  wireLectureEvents();
}

async function loadHelpingMaterials() {
  try {
    const snap = await getDocs(query(collection(db, "helpingMaterials"), where("teacherId", "==", state.me.uid)));
    state.helpingMaterials = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(sortHelpingMaterials);
    state.helpingLoadError = "";
  } catch (error) {
    state.helpingMaterials = [];
    state.helpingLoadError = uploadErrorText(error);
    console.warn("Helping material list could not be loaded:", error);
  }
}

function sortHelpingMaterials(a, b) {
  return classNameById(a.classId).localeCompare(classNameById(b.classId))
    || (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0)
    || String(a.title || "").localeCompare(String(b.title || ""));
}

function renderHelpingMaterials() {
  const container = qs("#helpingList");
  if (!container) return;
  container.innerHTML = state.helpingMaterials
    .map((m) => {
      const klass = state.classes.find((c) => c.id === m.classId);
      const files = (m.files || []).map((f) => `<li>
        <a href="${escapeHtml(fileHref(f))}" target="_blank" rel="noopener">${escapeHtml(f.name)}</a>
        <span class="meta">${escapeHtml(formatFileSize(f.size))}</span>
      </li>`).join("");
      return `<article class="item">
        <h4>${escapeHtml(m.title || "Untitled material")}</h4>
        <p class="meta">${escapeHtml(klass?.name || m.classId)}${m.category ? ` | ${escapeHtml(m.category)}` : ""} | ${fmtDate(m.updatedAt || m.createdAt)}</p>
        ${m.description ? `<p>${escapeHtml(m.description)}</p>` : ""}
        ${files ? `<ul class="lecture-file-list">${files}</ul>` : "<p>No files</p>"}
        <p>${m.link ? `<a href="${escapeHtml(m.link)}" target="_blank" rel="noopener">Reference Link</a>` : "No reference link"}</p>
        <div class="inline-actions">
          <button data-edit-helping="${m.id}" type="button">Edit</button>
          <button data-del-helping="${m.id}" type="button">Delete</button>
        </div>
      </article>`;
    })
    .join("") || (state.helpingLoadError
      ? `<p class="message bad">Helping material could not be loaded: ${escapeHtml(state.helpingLoadError)}<br />Deploy the updated <code>firestore.rules</code> to enable this tab.</p>`
      : "<p>No helping material yet.</p>");
}

async function refreshHelpingOnly() {
  await loadHelpingMaterials();
  renderHelpingMaterials();
  wireHelpingEvents();
}

function resetHelpingForm() {
  qs("#helpingForm")?.reset();
  qs("#helpingId").value = "";
  qs("#uploadHelpingBtn").textContent = "Upload Helping Material";
  updateHelpingFileSummary();
}

function wireHelpingEvents() {
  fresh("[data-edit-helping]").forEach((btn) => {
    if (btn.dataset.helpingEventBound === "true") return;
    btn.dataset.helpingEventBound = "true";
    btn.addEventListener("click", () => {
      const row = state.helpingMaterials.find((x) => x.id === btn.dataset.editHelping);
      if (!row) return;
      qs("#helpingId").value = row.id;
      qs("#helpingClassId").value = row.classId;
      qs("#helpingTitle").value = row.title || "";
      qs("#helpingCategory").value = row.category || "";
      qs("#helpingLink").value = row.link || "";
      qs("#helpingDescription").value = row.description || "";
      qs("#uploadHelpingBtn").textContent = "Update Helping Material";
      setHelpingUploadMsg(`Editing "${row.title || "material"}". Choose additional files only if needed.`);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  fresh("[data-del-helping]").forEach((btn) => {
    if (btn.dataset.helpingEventBound === "true") return;
    btn.dataset.helpingEventBound = "true";
    btn.addEventListener("click", async () => {
      const row = state.helpingMaterials.find((x) => x.id === btn.dataset.delHelping);
      if (!row) return;
      if (!confirm("Delete this helping material?")) return;
      for (const f of row.files || []) {
        if (f.path) await deleteObject(ref(storage, f.path)).catch(() => {});
        if (f.fileId) await deleteFirestorePayload(f.fileId).catch(() => {});
      }
      await deleteDoc(doc(db, "helpingMaterials", row.id));
      if (qs("#helpingId").value === row.id) resetHelpingForm();
      await refreshHelpingOnly();
    });
  });
}

function renderQuestionBuilder() {
  renderQuizBuilderStats();
  paintQuizTimes();
  renderAllQuestionsEditor();
  wireAllQuestionsEditor();
  if (!state.quizQuestions.length) {
    qs("#questionBuilder").innerHTML = "<p>No questions added yet.</p>";
    return;
  }
  state.activeQuestionIndex = Math.max(0, Math.min(state.activeQuestionIndex, state.quizQuestions.length - 1));
  const q = state.quizQuestions[state.activeQuestionIndex];
  if (q.type === "mcq" && Number(q.maxMarks) !== 1) q.maxMarks = 1;
  if (q.type === "theory" && (!Number.isFinite(Number(q.maxMarks)) || Number(q.maxMarks) < 1)) q.maxMarks = 5;
  const prevListScroll = qs(".question-list")?.scrollTop || 0;
  const rows = state.quizQuestions
    .map((item, i) => `<div class="question-row ${i === state.activeQuestionIndex ? "active" : ""}">
      <p class="question-row-head"><strong>Q${i + 1}</strong> <span class="q-type-pill">${item.type.toUpperCase()}</span> <span class="meta question-row-marks">${item.type === "mcq" ? 1 : Number(item.maxMarks || 5)} mark${(item.type === "mcq" ? 1 : Number(item.maxMarks || 5)) === 1 ? "" : "s"}</span></p>
      <p class="meta question-row-prompt">${escapeHtml((item.promptHtml || "").slice(0, 70) || "No prompt yet")}</p>
      <div class="question-row-actions">
        <button data-select-q="${i}" type="button" title="Edit">✏️</button>
        <button data-up-q="${i}" type="button" title="Move up" ${i === 0 ? "disabled" : ""}>⬆️</button>
        <button data-down-q="${i}" type="button" title="Move down" ${i === state.quizQuestions.length - 1 ? "disabled" : ""}>⬇️</button>
        <button data-dup-q="${i}" type="button" title="Duplicate">⧉</button>
        <button data-remove-q="${i}" type="button" title="Delete" class="question-row-del">🗑️</button>
      </div>
    </div>`)
    .join("");
  const mcqOptions = q.options
    .map((opt, oi) => `<label>Option ${oi + 1}<input data-current-opt="${oi}" value="${escapeHtml(opt)}" /></label>`)
    .join("");

  qs("#questionBuilder").innerHTML = `<div class="quiz-builder">
    <div class="question-list">${rows}</div>
    <div class="question-editor">
      <div class="inline-actions">
        <strong>Editing Q${state.activeQuestionIndex + 1}</strong>
        <select id="currentQuestionType">
          <option value="mcq" ${q.type === "mcq" ? "selected" : ""}>MCQ</option>
          <option value="theory" ${q.type === "theory" ? "selected" : ""}>Theory</option>
        </select>
      </div>
      <div class="toolbar">
        <button data-current-wrap="b" type="button"><b>B</b></button>
        <button data-current-wrap="i" type="button"><i>I</i></button>
        <button data-current-wrap="code" type="button">Code</button>
        <button data-current-wrap="latex" type="button">LaTeX</button>
      </div>
      <label>Prompt<textarea id="currentPrompt" rows="4">${escapeHtml(q.promptHtml || "")}</textarea></label>
      <label>Image<input id="currentImage" type="file" accept="image/*" /></label>
      ${q.imageDataUrl ? `<p><img src="${q.imageDataUrl}" alt="question image" style="max-width: 220px; border:1px solid #d9e0e6;" /></p>` : ""}
      ${q.type === "mcq" ? `
        ${mcqOptions}
        <label>Correct Option Index (1-4)<input id="currentCorrectIndex" type="number" min="1" max="4" value="${q.correctIndex}" /></label>
      ` : `
        <label>Model Answer<textarea id="currentTheoryAnswer" rows="3">${escapeHtml(q.theoryAnswer || "")}</textarea></label>
      `}
      <label>Question Marks
        <input id="currentQuestionMarks" type="number" min="1" step="1" value="${q.type === "mcq" ? 1 : Number(q.maxMarks || 5)}" ${q.type === "mcq" ? "disabled" : ""} />
      </label>
      <p class="meta">${q.type === "mcq" ? "MCQ marks are fixed to 1." : "Set marks for this short question."}</p>
      <label>Different time for this question only (seconds, optional)<input id="currentQuestionTimer" type="number" min="5" max="7200" value="${q.questionTimeSec || ""}" placeholder="${questionSeconds({ type: q.type }, chosenTimes()) || "No timer"}" /></label>
      <p class="meta">Leave it empty: the time for all ${q.type === "mcq" ? "MCQs" : "short questions"} is set once in Quiz Setup.</p>
    </div>
  </div>`;
  const listEl = qs(".question-list");
  if (listEl) listEl.scrollTop = prevListScroll;
}

function renderAllQuestionsEditor() {
  const container = qs("#quizAllQuestionsEditor");
  if (!container) return;
  const countEl = qs("#importedCount");
  if (countEl) countEl.textContent = String(state.quizQuestions.length);
  if (!state.quizQuestions.length) {
    container.innerHTML = "<p class='meta'>No questions yet. Add questions above or import a CSV.</p>";
    return;
  }
  container.innerHTML = state.quizQuestions
    .map((q, i) => {
      const promptText = (q.promptHtml || "").replace(/<[^>]+>/g, "");
      const fields = q.type === "mcq"
        ? `<div class="quiz-allq-options">
            ${q.options.map((opt, oi) => `<input data-aq-opt="${i}:${oi}" value="${escapeHtml(opt)}" placeholder="${String.fromCharCode(65 + oi)}" />`).join("")}
          </div>
          <label class="quiz-allq-correct">Correct
            <select data-aq-correct="${i}">
              ${[1, 2, 3, 4].map((n) => `<option value="${n}" ${Number(q.correctIndex) === n ? "selected" : ""}>${String.fromCharCode(64 + n)}</option>`).join("")}
            </select>
          </label>`
        : `<textarea data-aq-theory="${i}" rows="2" placeholder="Model answer (used for AI auto-grading)">${escapeHtml(q.theoryAnswer || "")}</textarea>
          <label class="quiz-allq-marks">Marks
            <input data-aq-marks="${i}" type="number" min="1" step="1" value="${Number(q.maxMarks || 5)}" />
          </label>`;
      return `<div class="quiz-allq-card">
        <div class="quiz-allq-head">
          <span class="quiz-allq-no">Q${i + 1}</span>
          <span class="q-type-pill">${q.type.toUpperCase()}</span>
          <button type="button" data-aq-toggle-type="${i}" title="Switch question type">⇄ Switch</button>
          <button type="button" data-aq-del="${i}" title="Delete this question">🗑️</button>
        </div>
        <textarea data-aq-prompt="${i}" rows="2" placeholder="Question prompt">${escapeHtml(promptText)}</textarea>
        ${fields}
      </div>`;
    })
    .join("");
}

function wireAllQuestionsEditor() {
  qsa("[data-aq-prompt]").forEach((el) => {
    el.addEventListener("input", (e) => {
      const i = Number(el.dataset.aqPrompt);
      if (!state.quizQuestions[i]) return;
      state.quizQuestions[i].promptHtml = e.target.value;
      scheduleDraftAutosave();
    });
  });
  qsa("[data-aq-opt]").forEach((el) => {
    el.addEventListener("input", (e) => {
      const [i, oi] = el.dataset.aqOpt.split(":").map(Number);
      if (!state.quizQuestions[i]) return;
      state.quizQuestions[i].options[oi] = e.target.value;
      scheduleDraftAutosave();
    });
  });
  qsa("[data-aq-correct]").forEach((el) => {
    el.addEventListener("change", (e) => {
      const i = Number(el.dataset.aqCorrect);
      if (!state.quizQuestions[i]) return;
      state.quizQuestions[i].correctIndex = Number(e.target.value);
      scheduleDraftAutosave();
    });
  });
  qsa("[data-aq-theory]").forEach((el) => {
    el.addEventListener("input", (e) => {
      const i = Number(el.dataset.aqTheory);
      if (!state.quizQuestions[i]) return;
      state.quizQuestions[i].theoryAnswer = e.target.value;
      scheduleDraftAutosave();
    });
  });
  qsa("[data-aq-marks]").forEach((el) => {
    el.addEventListener("input", (e) => {
      const i = Number(el.dataset.aqMarks);
      if (!state.quizQuestions[i]) return;
      const n = Number(e.target.value || 0);
      state.quizQuestions[i].maxMarks = Number.isFinite(n) && n > 0 ? n : 1;
      scheduleDraftAutosave();
    });
  });
  qsa("[data-aq-toggle-type]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.aqToggleType);
      const q = state.quizQuestions[i];
      if (!q) return;
      q.type = q.type === "mcq" ? "theory" : "mcq";
      q.questionTimeSec = 0; // the time of an MCQ does not fit a short question, and the other way round
      if (q.type === "mcq") q.maxMarks = 1;
      if (q.type === "theory" && (!Number.isFinite(Number(q.maxMarks)) || Number(q.maxMarks) < 1)) q.maxMarks = 5;
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      scheduleDraftAutosave();
    });
  });
  qsa("[data-aq-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.aqDel);
      state.quizQuestions.splice(i, 1);
      state.activeQuestionIndex = Math.max(0, state.activeQuestionIndex - 1);
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      scheduleDraftAutosave();
    });
  });
}

function wrapTextArea(el, type) {
  const start = el.selectionStart || 0;
  const end = el.selectionEnd || 0;
  const text = el.value;
  const selected = text.slice(start, end) || "text";
  const wrappers = {
    b: ["<b>", "</b>"],
    i: ["<i>", "</i>"],
    code: ["<pre><code>", "</code></pre>"],
    latex: ["$$", "$$"],
  };
  const [open, close] = wrappers[type] || ["", ""];
  const next = `${text.slice(0, start)}${open}${selected}${close}${text.slice(end)}`;
  el.value = next;
}

async function compressImageToDataUrl(file, maxWidth = 1200, quality = 0.72) {
  const img = await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = reject;
    image.src = url;
  });
  const scale = Math.min(1, maxWidth / img.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

async function autosaveDraft() {
  const payload = buildQuizPayload();
  if (!payload.classId || !payload.quizNumber) {
    setDraftStatus("Select class and quiz number to enable draft save.");
    return false;
  }
  if (payload.questions.length === 0) {
    setDraftStatus("Add at least one question to save draft.");
    return false;
  }
  const nextHash = draftPayloadHash(payload);
  if (!state.draftDirty && nextHash === state.lastDraftHash) return true;
  setDraftStatus("Saving draft...");
  const draftId = `${state.me.uid}_${payload.classId}_q${payload.quizNumber}`;
  try {
    await setDoc(doc(db, "quizDrafts", draftId), {
      ...payload,
      teacherId: state.me.uid,
      status: "draft",
      updatedAt: serverTimestamp(),
    }, { merge: true });
    qs("#quizDraftId").value = draftId;
    state.lastDraftHash = nextHash;
    state.draftDirty = false;
    setDraftStatus(`Draft saved at ${new Date().toLocaleTimeString()}`);
    return true;
  } catch (err) {
    setDraftStatus(`Draft save failed: ${err.message || "permission/network error"}`);
    throw err;
  }
}

function scheduleDraftAutosave() {
  clearTimeout(state.draftTimer);
  markDraftDirty();
  state.draftTimer = setTimeout(() => {
    autosaveDraft().catch(() => {});
  }, 1000);
}

function validateQuestions(questions, { strict = true } = {}) {
  if (!questions.length) throw new Error("Add at least one question.");
  if (!strict) return;
  for (let idx = 0; idx < questions.length; idx++) {
    const q = questions[idx];
    if (!String(q.promptHtml || "").trim()) {
      throw new Error(`Question ${idx + 1} is missing a prompt. Please add a question prompt/text.`);
    }
    if (q.type === "mcq") {
      const emptyOpt = (q.options || []).findIndex((o) => !String(o || "").trim());
      if (emptyOpt !== -1) {
        throw new Error(`Question ${idx + 1}, Option ${String.fromCharCode(65 + emptyOpt)} is empty. All MCQ options are required.`);
      }
      if (q.correctIndex < 1 || q.correctIndex > 4) {
        throw new Error(`Question ${idx + 1}: Correct answer must be between A-D.`);
      }
      if (Number(q.maxMarks) !== 1) throw new Error(`Question ${idx + 1}: MCQ marks must be 1.`);
    } else {
      if (!Number.isFinite(Number(q.maxMarks)) || Number(q.maxMarks) < 1) {
        throw new Error(`Question ${idx + 1}: Theory question marks must be >= 1.`);
      }
    }
  }
}

function wireQuestionBuilderInputs() {
  qsa("[data-select-q]").forEach((el) => {
    el.addEventListener("click", () => {
      state.activeQuestionIndex = Number(el.dataset.selectQ);
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
    });
  });
  qsa("[data-remove-q]").forEach((el) => {
    el.addEventListener("click", () => {
      state.quizQuestions.splice(Number(el.dataset.removeQ), 1);
      state.activeQuestionIndex = Math.max(0, state.activeQuestionIndex - 1);
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      scheduleDraftAutosave();
    });
  });
  qsa("[data-up-q]").forEach((el) => {
    el.addEventListener("click", () => {
      const i = Number(el.dataset.upQ);
      if (i <= 0) return;
      const tmp = state.quizQuestions[i - 1];
      state.quizQuestions[i - 1] = state.quizQuestions[i];
      state.quizQuestions[i] = tmp;
      state.activeQuestionIndex = i - 1;
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      scheduleDraftAutosave();
    });
  });
  qsa("[data-down-q]").forEach((el) => {
    el.addEventListener("click", () => {
      const i = Number(el.dataset.downQ);
      if (i >= state.quizQuestions.length - 1) return;
      const tmp = state.quizQuestions[i + 1];
      state.quizQuestions[i + 1] = state.quizQuestions[i];
      state.quizQuestions[i] = tmp;
      state.activeQuestionIndex = i + 1;
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      scheduleDraftAutosave();
    });
  });
  qsa("[data-dup-q]").forEach((el) => {
    el.addEventListener("click", () => {
      const i = Number(el.dataset.dupQ);
      const src = state.quizQuestions[i];
      if (!src) return;
      state.quizQuestions.splice(i + 1, 0, normalizeQuestion(JSON.parse(JSON.stringify(src))));
      state.activeQuestionIndex = i + 1;
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      scheduleDraftAutosave();
    });
  });

  const current = state.quizQuestions[state.activeQuestionIndex];
  if (!current) return;
  qs("#currentQuestionType")?.addEventListener("change", (e) => {
    current.type = e.target.value === "theory" ? "theory" : "mcq";
    current.questionTimeSec = 0;
    if (current.type === "mcq") current.maxMarks = 1;
    if (current.type === "theory" && (!Number.isFinite(Number(current.maxMarks)) || Number(current.maxMarks) < 1)) current.maxMarks = 5;
    renderQuestionBuilder();
    wireQuestionBuilderInputs();
    scheduleDraftAutosave();
  });
  qs("#currentPrompt")?.addEventListener("input", (e) => {
    current.promptHtml = e.target.value;
    scheduleDraftAutosave();
  });
  qsa("[data-current-wrap]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const textarea = qs("#currentPrompt");
      wrapTextArea(textarea, btn.dataset.currentWrap);
      textarea.dispatchEvent(new Event("input"));
    });
  });
  qsa("[data-current-opt]").forEach((el) => {
    el.addEventListener("input", (e) => {
      current.options[Number(e.target.dataset.currentOpt)] = e.target.value;
      scheduleDraftAutosave();
    });
  });
  qs("#currentCorrectIndex")?.addEventListener("input", (e) => {
    current.correctIndex = Number(e.target.value);
    scheduleDraftAutosave();
  });
  qs("#currentTheoryAnswer")?.addEventListener("input", (e) => {
    current.theoryAnswer = e.target.value;
    scheduleDraftAutosave();
  });
  qs("#currentQuestionMarks")?.addEventListener("input", (e) => {
    const n = Number(e.target.value || 0);
    current.maxMarks = Number.isFinite(n) && n > 0 ? n : 1;
    scheduleDraftAutosave();
  });
  qs("#currentQuestionTimer")?.addEventListener("input", (e) => {
    current.questionTimeSec = Number(e.target.value || 0);
    paintQuizTimes();
    scheduleDraftAutosave();
  });
  qs("#currentImage")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    current.imageName = file.name;
    current.imageDataUrl = await compressImageToDataUrl(file);
    renderQuestionBuilder();
    wireQuestionBuilderInputs();
    scheduleDraftAutosave();
  });
}

function parsePastedQuestions(rawText) {
  const blocks = String(rawText || "").split(/\n\s*\n/g).map((b) => b.trim()).filter(Boolean);
  const out = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const prompt = lines[0].replace(/^q[\).\s:-]*/i, "").trim();
    if (!prompt) continue;
    const options = ["", "", "", ""];
    let answerRaw = "";
    const theoryParts = [];
    for (const line of lines.slice(1)) {
      const optMatch = line.match(/^([A-Da-d])[)\].:\s-]+(.+)$/);
      if (optMatch) {
        const idx = optMatch[1].toUpperCase().charCodeAt(0) - 65;
        options[idx] = optMatch[2].trim();
        continue;
      }
      const ansMatch = line.match(/^answer[\s:-]+(.+)$/i);
      if (ansMatch) {
        answerRaw = ansMatch[1].trim();
        continue;
      }
      theoryParts.push(line);
    }
    const isMcq = options.every((o) => o.trim());
    if (isMcq) {
      let correctIndex = 1;
      if (/^[A-Da-d]$/.test(answerRaw)) {
        correctIndex = (answerRaw.toUpperCase().charCodeAt(0) - 65) + 1;
      } else if (options.includes(answerRaw)) {
        correctIndex = options.indexOf(answerRaw) + 1;
      }
      out.push(normalizeQuestion({ type: "mcq", promptHtml: prompt, options, correctIndex }));
    } else {
      out.push(normalizeQuestion({ type: "theory", promptHtml: prompt, theoryAnswer: theoryParts.join(" ") || answerRaw }));
    }
  }
  return out;
}

function quizStatusBadge(quiz, draft) {
  if (quiz?.status === "published") {
    const phase = quizPhase(quiz);
    return phase === "live" ? { badge: "Live", tone: "green" } : phase === "over" ? { badge: "Time over", tone: "amber" } : { badge: "Published", tone: "blue" };
  }
  if (quiz?.status === "archived") return { badge: "Archived", tone: "slate" };
  if (quiz) return { badge: "Saved", tone: "slate" };
  if (draft) return { badge: "Draft", tone: "amber" };
  return { badge: "", tone: "slate" };
}

// One line about the shared timer of a published quiz. The time left counts down on the page.
function quizClockHtml(quiz) {
  const phase = quizPhase(quiz);
  const end = quizEndMs(quiz);
  if (!end || phase === "closed") return "";
  return phase === "live"
    ? `<p class="quiz-clock"><i class="bi bi-stopwatch" aria-hidden="true"></i><span>Timer running for the whole class: <strong data-quiz-ends="${end}">${formatLeft((end - serverNow()) / 1000)}</strong> left. The quiz closes for every student at ${escapeHtml(formatEnd(end))}.</span></p>`
    : `<p class="quiz-clock is-over"><i class="bi bi-alarm" aria-hidden="true"></i><span>Time is over. The quiz closed for every student at ${escapeHtml(formatEnd(end))}. "Start again" gives ${Number(quiz.durationMin || 1)} new minutes to everyone who has not used their attempt.</span></p>`;
}

// Counts down on the page and redraws the quiz page once when the time of a quiz ends.
function tickQuizClocks() {
  let ended = false;
  qsa("[data-quiz-ends]").forEach((el) => {
    const left = (Number(el.dataset.quizEnds) - serverNow()) / 1000;
    if (left <= 0) ended = true;
    el.textContent = formatLeft(left);
  });
  if (!ended) return;
  renderQuizLibrary();
  wireDynamicEvents();
}

function quizMarks(questions = []) {
  return questions.reduce((sum, x) => sum + Number(x.type === "theory" ? (x.maxMarks || 0) : 1), 0);
}

function questionPreviewHtml(questions = []) {
  if (!questions.length) return "<p class='ws-empty'>No questions yet.</p>";
  return `<ol class="q-preview">${questions.map((q) => {
    const marks = q.type === "theory" ? Number(q.maxMarks || 0) : 1;
    const body = q.type === "theory"
      ? (q.theoryAnswer ? `<p class="q-answer"><span>Model answer:</span> ${escapeHtml(q.theoryAnswer)}</p>` : "")
      : `<ul class="q-options">${(q.options || []).map((o, i) => `<li class="${Number(q.correctIndex) === i + 1 ? "correct" : ""}">${String.fromCharCode(65 + i)}. ${escapeHtml(o)}</li>`).join("")}</ul>`;
    const text = escapeHtml(String(q.promptHtml || "").replace(/<[^>]+>/g, " "));
    return `<li><div class="q-head"><span class="q-text">${text}</span><span class="status-badge tone-${q.type === "theory" ? "violet" : "blue"}">${q.type === "theory" ? "Theory" : "MCQ"} · ${marks}</span></div>${body}</li>`;
  }).join("")}</ol>`;
}

function renderQuizLibrary() {
  const menusEl = qs("#quizLibraryMenus");
  const listEl = qs("#quizDraftsList");
  if (!menusEl || !listEl) return;
  const classId = ensureClassSelection("quizLibClass");
  const numbers = [...new Set([
    ...state.quizzes.filter((q) => q.classId === classId).map((q) => Number(q.quizNumber)),
    ...state.quizDrafts.filter((d) => d.classId === classId).map((d) => Number(d.quizNumber)),
  ])].filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!numbers.includes(Number(state.quizLibItem)) || state.quizLibItem === "") state.quizLibItem = numbers.length ? String(numbers[0]) : "";
  const pick = (n) => ({
    quiz: state.quizzes.find((q) => q.classId === classId && Number(q.quizNumber) === n),
    draft: state.quizDrafts.find((d) => d.classId === classId && Number(d.quizNumber) === n),
  });
  const items = numbers.map((n) => {
    const { quiz, draft } = pick(n);
    const src = quiz || draft;
    const st = quizStatusBadge(quiz, draft);
    const when = src?.scheduledDate ? `On ${shortDate(src.scheduledDate)}` : `${(src?.questions || []).length} questions`;
    return { id: String(n), name: `Quiz ${n}`, meta: `${when} · ${quizMarks(src?.questions)} marks`, badge: st.badge, tone: st.tone };
  });
  const countFor = (c) => {
    const n = new Set([...state.quizzes, ...state.quizDrafts].filter((q) => q.classId === c.id).map((q) => Number(q.quizNumber))).size;
    return `${n} quiz${n === 1 ? "" : "zes"}`;
  };
  menusEl.innerHTML = classMenuHtml(classId, "quiz-lib-class", countFor)
    + (classId && !items.length ? "<p class='ws-empty'>No quizzes in this class yet. Use New quiz.</p>" : itemMenuHtml("Quiz", items, state.quizLibItem, "quiz-lib-item"));

  if (!state.quizLibItem) {
    listEl.innerHTML = "";
    return;
  }
  const n = Number(state.quizLibItem);
  const { quiz, draft } = pick(n);
  const src = quiz || draft;
  const className = state.classes.find((c) => c.id === classId)?.name || classId;
  const questions = (draft || quiz)?.questions || [];
  const mcq = questions.filter((x) => x.type !== "theory").length;
  const st = quizStatusBadge(quiz, draft);
  const antiCheatOn = quiz?.antiCheatEnabled !== false;

  const quizActions = quiz ? `
      <button data-edit-quiz="${quiz.id}" type="button" class="ws-btn"><i class="bi bi-pencil" aria-hidden="true"></i> Edit</button>
      <button data-toggle-publish="${quiz.id}" type="button" class="ws-btn ${quiz.status === "published" ? "" : "ws-btn-primary"}">${quiz.status === "published" ? "Move to draft" : "Publish"}</button>
      <button data-toggle-start="${quiz.id}" type="button" class="ws-btn">${quizPhase(quiz) === "live" ? "Stop attempts" : quizPhase(quiz) === "over" ? "Start again" : "Start attempts"}</button>
      <button data-toggle-anticheat="${quiz.id}" type="button" class="ws-btn ${antiCheatOn ? "anticheat-on" : "anticheat-off"}"><i class="bi bi-shield-check" aria-hidden="true"></i> Anti-cheat ${antiCheatOn ? "on" : "off"}</button>
      <button data-toggle-archive="${quiz.id}" type="button" class="ws-btn">${quiz.status === "archived" ? "Unarchive" : "Archive"}</button>
      <button data-del-quiz="${quiz.id}" type="button" class="ws-btn ws-btn-danger"><i class="bi bi-trash" aria-hidden="true"></i> Delete</button>` : "";
  const draftActions = draft ? `
      <button data-edit-draft="${draft.id}" type="button" class="ws-btn"><i class="bi bi-pencil" aria-hidden="true"></i> Edit draft</button>
      <button data-publish-draft="${draft.id}" type="button" class="ws-btn ws-btn-primary"><i class="bi bi-send" aria-hidden="true"></i> Publish${quiz ? " draft changes" : ""}</button>
      <button data-del-draft="${draft.id}" type="button" class="ws-btn ws-btn-danger"><i class="bi bi-trash" aria-hidden="true"></i> Delete draft</button>` : "";

  const planned = src?.scheduledDate ? `<i class="bi bi-calendar-event" aria-hidden="true"></i> Planned for ${escapeHtml(shortDate(src.scheduledDate))} · ` : "";
  listEl.innerHTML = `<article class="ws-detail">
    <header class="ws-detail-head">
      <div>
        <p class="ws-eyebrow">Quiz ${n} · ${escapeHtml(className)} ${st.badge ? `<span class="status-badge tone-${st.tone}">${escapeHtml(st.badge)}</span>` : ""}</p>
        <h3>${escapeHtml(src?.title || `Quiz ${n}`)}</h3>
        <p class="meta">${planned}${Number(src?.durationMin || 0)} min · ${Number(src?.attemptLimit || 1)} attempt(s)${draft && !quiz ? " · not visible to students" : ""}</p>
      </div>
      <div class="ws-actions">${draftActions}${quizActions}</div>
    </header>
    ${quiz ? quizClockHtml(quiz) : ""}
    ${statTilesHtml([
      { label: "Questions", value: questions.length },
      { label: "MCQ (auto-marked)", value: mcq, tone: "blue" },
      { label: "Theory (you mark)", value: questions.length - mcq, tone: "violet" },
      { label: "Total marks", value: quizMarks(questions), tone: "green" },
    ])}
    ${quiz && draft ? "<p class='ws-note'>This quiz has unpublished draft changes. Publishing the draft replaces the live version.</p>" : ""}
    <details class="ws-section" open><summary>Questions</summary>${questionPreviewHtml(questions)}</details>
  </article>`;
}

function renderQuizDrafts() {
  renderQuizLibrary();
}

// ---------- Quiz results (worked out from the attempts, so every quiz with attempts shows up) ----------
function attemptStudentKey(a) {
  return a.studentKey || studentKey(a.studentRollNo, a.studentName);
}

function latestAttemptPerStudent(attempts) {
  const byStudent = new Map();
  attempts.forEach((a) => {
    const key = attemptStudentKey(a);
    const prev = byStudent.get(key);
    if (!prev || (a.submittedAt?.seconds || 0) > (prev.submittedAt?.seconds || 0)) byStudent.set(key, a);
  });
  return [...byStudent.values()];
}

function quizResultSummary(quiz) {
  const attempts = state.quizAttemptsReview.filter((a) => a.quizId === quiz.id);
  const latest = latestAttemptPerStudent(attempts);
  const enrolled = state.enrollments.filter((e) => e.classId === quiz.classId);
  const attemptedKeys = new Set(attempts.map(attemptStudentKey));
  const notAttempted = enrolled.filter((e) => !attemptedKeys.has(studentKey(e.rollNo, e.studentName))).sort(byRoll);
  const attemptedEnrolled = enrolled.filter((e) => attemptedKeys.has(studentKey(e.rollNo, e.studentName))).length;
  const percents = latest.map((a) => attemptTotals(quiz, a).percent);
  const avg = percents.length ? Math.round(percents.reduce((x, y) => x + y, 0) / percents.length * 10) / 10 : null;
  return {
    attempts, latest, enrolled, notAttempted, attemptedEnrolled, avg,
    high: percents.length ? Math.max(...percents) : null,
    low: percents.length ? Math.min(...percents) : null,
    pendingTheory: attempts.filter((a) => a.theoryPending).length,
    locked: attempts.filter((a) => a.locked && !a.unlockedAt).length,
    lastSubmit: attempts.slice().sort(bySubmittedDesc)[0]?.submittedAt,
  };
}

function quizzesWithResults(classId, quizId) {
  return state.quizzes
    .filter((q) => q.classId === classId && (!quizId || q.id === quizId))
    .filter((q) => q.status === "published" || state.quizAttemptsReview.some((a) => a.quizId === q.id))
    .sort((a, b) => Number(a.quizNumber || 0) - Number(b.quizNumber || 0));
}

function quizHeadHtml(quiz, actionsHtml = "") {
  const st = quizStatusBadge(quiz, null);
  const questions = quiz.questions || [];
  return `<header class="ws-detail-head">
      <div>
        <p class="ws-eyebrow">Quiz ${escapeHtml(String(quiz.quizNumber ?? "?"))} · ${escapeHtml(classNameById(quiz.classId))} ${st.badge ? `<span class="status-badge tone-${st.tone}">${escapeHtml(st.badge)}</span>` : ""}</p>
        <h3>${escapeHtml(quiz.title || "Untitled quiz")}</h3>
        <p class="meta">${questions.length} questions · ${quizMarks(questions)} marks · ${Number(quiz.durationMin || 0)} min${questionTimesText(quiz) ? ` (${escapeHtml(questionTimesText(quiz))})` : ""} · anti-cheat ${quiz.antiCheatEnabled === false ? "off" : `on (${Number(quiz.antiCheatLimit || 3)} warnings)`}</p>
      </div>
      <div class="ws-actions">${actionsHtml}</div>
    </header>`;
}

const pct = (value) => (value === null || value === undefined ? "-" : `${value}%`);

async function renderQuizAnalytics(reload = false) {
  if (reload) state.quizAttemptsReview = (await fetchMine("quizAttempts")).sort(bySubmittedDesc);
  renderQuizClassFilterControls();
  const listEl = qs("#quizAnalyticsList");
  if (!listEl) return;
  const quizzes = quizzesWithResults(state.analyticsClassFilter, state.analyticsQuizFilter);
  listEl.innerHTML = quizzes.map((quiz) => {
    const sum = quizResultSummary(quiz);
    const stats = questionStats(quiz, sum.latest);
    const canExport = canExportQuizResults(quiz.id, quiz.classId);
    const breakdown = stats.map((q, i) => {
      const full = plainText(quiz.questions[i].promptHtml || quiz.questions[i].text || "");
      const text = escapeHtml(full.length > 160 ? `${full.slice(0, 157).trimEnd()}...` : full);
      if (q.theory) {
        return `<li class="qb-row"><span class="qb-no">Q${i + 1}</span><div class="qb-main"><p class="qb-text">${text}</p><p class="meta">Short question · answered by ${q.answered} of ${q.total}</p></div></li>`;
      }
      const tone = q.percent >= 70 ? "ok" : q.percent >= 40 ? "warn" : "bad";
      const wrongNote = q.topWrong >= 0 ? ` · most chosen wrong option: ${String.fromCharCode(65 + q.topWrong)} (${q.counts[q.topWrong]})` : "";
      return `<li class="qb-row"><span class="qb-no">Q${i + 1}</span><div class="qb-main">
          <p class="qb-text">${text}</p>
          <div class="qb-bar tone-${tone}"><span style="width:${q.percent}%"></span></div>
          <p class="meta">${q.correct} of ${q.total} correct (${q.percent}%) · ${q.wrong} wrong · ${q.skipped} not answered${wrongNote}</p>
        </div></li>`;
    }).join("");
    return `<article class="ws-detail">
      ${quizHeadHtml(quiz, `<button type="button" class="ws-btn" data-download-quiz-results="${quiz.id}" ${canExport && sum.attempts.length ? "" : "disabled"}><i class="bi bi-download" aria-hidden="true"></i> ${canExport ? "Results CSV (Excel)" : "Export after theory marking"}</button>`)}
      ${statTilesHtml([
        { label: "Enrolled", value: sum.enrolled.length },
        { label: "Attempted", value: sum.attemptedEnrolled, tone: "blue" },
        { label: "Not attempted", value: sum.notAttempted.length, tone: sum.notAttempted.length ? "amber" : "" },
        { label: "Average score", value: pct(sum.avg), tone: "green" },
        { label: "Highest", value: pct(sum.high) },
        { label: "Lowest", value: pct(sum.low) },
        { label: "Theory to mark", value: sum.pendingTheory, tone: sum.pendingTheory ? "violet" : "" },
      ])}
      <p class="meta">${sum.attempts.length} attempt${sum.attempts.length === 1 ? "" : "s"} in total${sum.lastSubmit ? ` · last submitted ${timestampToText(sum.lastSubmit)}` : ""}. Averages use each student's latest attempt.</p>
      <details class="ws-section" ${sum.latest.length ? "open" : ""}>
        <summary>Question breakdown</summary>
        ${sum.latest.length ? `<ol class="qb-list">${breakdown}</ol>` : "<p class='ws-empty'>No attempts yet.</p>"}
      </details>
      <details class="ws-section">
        <summary>Not attempted (${sum.notAttempted.length})</summary>
        ${sum.notAttempted.length
          ? `<ul class="name-grid">${sum.notAttempted.map((e) => `<li><span>${escapeHtml(e.studentName)}</span><span class="meta">${escapeHtml(e.rollNo)}</span></li>`).join("")}</ul>`
          : "<p class='ok'>Everyone enrolled has attempted.</p>"}
      </details>
    </article>`;
  }).join("") || "<p class='ws-empty'>No published quizzes in this class yet.</p>";
}

function attemptDetailHtml(quiz, a) {
  const theoryQuestions = (quiz.questions || []).filter((q) => q.type === "theory");
  const hasModelAnswers = theoryQuestions.some((q) => String(q.theoryAnswer || "").trim());
  const othersToMark = state.quizAttemptsReview.some((x) => x.quizId === quiz.id && x.theoryPending && x.id !== a.id);
  const marking = theoryQuestions.length
    ? `<div class="ws-form-actions">
        ${hasModelAnswers ? `<button data-ai-grade-attempt="${a.id}" type="button" class="ws-btn"><i class="bi bi-stars" aria-hidden="true"></i> Suggest marks</button>` : ""}
        <button data-save-attempt-review="${a.id}" type="button" class="ws-btn ${othersToMark ? "" : "ws-btn-primary"}"><i class="bi bi-save" aria-hidden="true"></i> Save marks</button>
        ${othersToMark ? `<button data-save-attempt-review="${a.id}" data-open-next="1" type="button" class="ws-btn ws-btn-primary"><i class="bi bi-arrow-down-circle" aria-hidden="true"></i> Save and next student</button>` : ""}
      </div>
      ${hasModelAnswers ? "" : "<p class='meta small'>Add a model answer to the short questions to get suggested marks.</p>"}`
    : "";
  return `<div class="rv-detail-body">${attemptSummaryHtml(quiz, a, { who: "teacher" })}${attemptReviewHtml(quiz, a)}${marking}</div>`;
}

function attemptRowHtml(quiz, a) {
  const t = attemptTotals(quiz, a);
  const st = attemptStatus(a);
  const warnings = Number(a.antiCheatViolationCount ?? a.focusLossCount ?? 0);
  const time = formatDuration(a.durationSec);
  const open = state.attemptOpen.has(a.id);
  const toMark = quizHasTheoryQuestions(quiz);
  const detail = `<tr class="rv-detail" data-attempt-detail="${a.id}" ${open ? "" : "hidden"}><td colspan="8">${open ? attemptDetailHtml(quiz, a) : ""}</td></tr>`;
  const unlock = canUnlockAttempt(a, quiz)
    ? `<button data-unlock-attempt="${a.id}" type="button" class="ws-btn" title="Allow re-attempt: let this student take the quiz again" aria-label="Allow re-attempt"><i class="bi bi-unlock" aria-hidden="true"></i><span class="btn-label"> Allow re-attempt</span></button>` : "";
  // Marks are saved: the student takes one line, so the next one to mark is close by.
  if (toMark && !a.theoryPending && !open) {
    return `<tr class="rv-row is-marked" data-attempt-row="${a.id}"><td colspan="8"><div class="rv-line">
        <i class="bi bi-check-circle-fill" aria-hidden="true"></i>
        <span class="rv-line-who"><strong>${escapeHtml(a.studentName || "Student")}</strong> <span class="meta">${escapeHtml(a.studentRollNo || "-")}</span></span>
        ${warnings ? `<span class="status-badge tone-amber" title="Anti-cheat warnings during the quiz">${warnings} warning${warnings === 1 ? "" : "s"}</span>` : ""}
        ${st.tone === "red" ? `<i class="bi bi-lock-fill rv-line-lock" title="${escapeHtml(st.label)}" aria-hidden="true"></i>` : ""}
        <strong class="rv-line-score">${t.final} / ${t.total}</strong>
        <span class="status-badge tone-${st.tone === "green" || st.tone === "amber" ? "green" : st.tone}">${st.tone === "green" || st.tone === "amber" ? "Marked" : escapeHtml(st.label)}</span>
        <span class="rv-line-actions"><button data-view-attempt="${a.id}" type="button" class="ws-btn" aria-expanded="false" aria-label="Open the answers and marks of ${escapeHtml(a.studentName || "this student")}"><i class="bi bi-pencil" aria-hidden="true"></i><span class="btn-label"> Open</span></button>${unlock}</span>
      </div></td></tr>
    ${detail}`;
  }
  const tone = t.percent >= 70 ? "ok" : t.percent >= 40 ? "warn" : "bad";
  const openLabel = toMark && a.theoryPending ? "Enter marks" : "View answers";
  return `<tr class="rv-row${open ? " is-open" : ""}" data-attempt-row="${a.id}">
      <td data-label="Student"><strong>${escapeHtml(a.studentName || "Student")}</strong><br><span class="meta">${escapeHtml(a.studentRollNo || "-")}</span>${Number(a.attemptNo || 1) > 1 ? ` <span class="status-badge tone-blue">Attempt ${Number(a.attemptNo)}</span>` : ""}</td>
      <td data-label="Score"><strong>${t.final} / ${t.total}</strong> <span class="meta">${t.percent}%</span><div class="qb-bar tone-${tone}"><span style="width:${Math.min(100, t.percent)}%"></span></div></td>
      <td data-label="Answers" class="nowrap"><span class="rv-count ok" title="Correct">${t.correct}</span><span class="rv-count bad" title="Wrong">${t.wrong}</span><span class="rv-count" title="Not answered">${t.skipped}</span></td>
      <td data-label="Submitted">${timestampToText(a.submittedAt)}</td>
      <td data-label="Time taken">${time || "<span class='meta'>Not recorded</span>"}</td>
      <td data-label="Warnings">${warnings ? `<span class="status-badge tone-${a.submitReason === "anti_cheat" || overLimitNote(a) ? "red" : "amber"}"${overLimitNote(a) ? ` title="${escapeHtml(overLimitNote(a))}"` : ""}>${warnings}${Number(a.antiCheatLimit) ? ` of ${Number(a.antiCheatLimit)}` : ""}</span>` : (a.antiCheatEnabled === false ? "<span class='meta'>Off</span>" : "0")}</td>
      <td data-label="Status"><span class="status-badge tone-${st.tone}">${escapeHtml(st.label)}</span></td>
      <td class="rv-actions"><button data-view-attempt="${a.id}" type="button" class="ws-btn ws-btn-primary" aria-expanded="${open}"><i class="bi bi-${open ? "chevron-up" : toMark && a.theoryPending ? "pencil" : "eye"}" aria-hidden="true"></i> ${open ? "Hide answers" : openLabel}</button>${unlock}</td>
    </tr>
    ${detail}`;
}

async function renderQuizAttemptReviews(reload = true) {
  if (reload) state.quizAttemptsReview = (await fetchMine("quizAttempts")).sort(bySubmittedDesc);
  renderQuizClassFilterControls();
  const listEl = qs("#quizAttemptReviewsList");
  if (!listEl) return;
  const classId = state.reviewClassFilter;
  const quizzes = quizzesWithResults(classId, state.reviewQuizFilter);
  const term = state.attemptSearch.trim().toLowerCase();
  const pendingCount = state.quizAttemptsReview.filter((a) => a.theoryPending && a.classId === classId && (!state.reviewQuizFilter || a.quizId === state.reviewQuizFilter)).length;
  const toolbar = quizzes.length ? `<div class="ws-toolbar rv-toolbar">
      <label class="rv-search"><i class="bi bi-search" aria-hidden="true"></i><input id="attemptSearch" type="search" placeholder="Search by student name or roll number" value="${escapeHtml(state.attemptSearch)}" aria-label="Search attempts" /></label>
      ${pendingCount ? `<button data-ai-grade-quiz-all="1" type="button" class="ws-btn"><i class="bi bi-stars" aria-hidden="true"></i> Suggest and save marks for ${pendingCount} unmarked</button>` : ""}
    </div>` : "";
  const sections = quizzes.map((quiz) => {
    const sum = quizResultSummary(quiz);
    const rows = sum.attempts
      .filter((a) => !term || `${a.studentName || ""} ${a.studentRollNo || ""}`.toLowerCase().includes(term))
      .sort((a, b) => byRoll(a, b) || Number(a.attemptNo || 1) - Number(b.attemptNo || 1));
    const table = rows.length
      ? `<div class="table-wrap rv-table"><table>
          <thead><tr><th>Student</th><th>Score</th><th title="Correct / wrong / not answered">Answers</th><th>Submitted</th><th>Time taken</th><th title="Anti-cheat warnings during the quiz">Warnings</th><th>Status</th><th></th></tr></thead>
          <tbody>${rows.map((a) => attemptRowHtml(quiz, a)).join("")}</tbody>
        </table></div>`
      : `<p class="ws-empty">${sum.attempts.length ? "No student matches the search." : "No student has attempted this quiz yet."}</p>`;
    return `<article class="ws-detail">
      ${quizHeadHtml(quiz, `<button type="button" class="ws-btn" data-download-quiz-results="${quiz.id}" ${canExportQuizResults(quiz.id, quiz.classId) && sum.attempts.length ? "" : "disabled"}><i class="bi bi-download" aria-hidden="true"></i> Results CSV</button>`)}
      ${statTilesHtml([
        { label: "Attempted", value: `${sum.attemptedEnrolled} / ${sum.enrolled.length}`, tone: "blue" },
        { label: "Average score", value: pct(sum.avg), tone: "green" },
        { label: "Theory to mark", value: sum.pendingTheory, tone: sum.pendingTheory ? "violet" : "" },
        { label: "Locked", value: sum.locked, tone: sum.locked ? "amber" : "" },
      ])}
      ${table}
    </article>`;
  }).join("");
  const orphan = state.quizAttemptsReview.filter((a) => a.classId === classId && !state.quizzes.some((q) => q.id === a.quizId)).length;
  listEl.innerHTML = toolbar + (sections || "<p class='ws-empty'>No published quizzes in this class yet.</p>")
    + (orphan ? `<p class="meta">${orphan} older attempt${orphan === 1 ? "" : "s"} belong to a quiz that was deleted, so the answers cannot be shown. They are still in the class results CSV.</p>` : "");
}

function renderQuizzes() {
  renderQuizLibrary();
}

// ---------- AI marking (suggestions live in assignmentAiReviews, readable by the owning teacher only) ----------
async function loadAssignmentKeys() {
  try {
    const snap = await getDocs(query(collection(db, "assignmentKeys"), where("teacherId", "==", state.me.uid)));
    state.assignmentKeys = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
  } catch {
    state.assignmentKeys = {};
  }
}

async function loadAiReviews() {
  try {
    const snap = await getDocs(query(collection(db, "assignmentAiReviews"), where("teacherId", "==", state.me.uid)));
    state.aiReviews = Object.fromEntries(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    state.aiReviewsError = "";
  } catch (err) {
    state.aiReviews = {};
    state.aiReviewsError = err.message || "AI suggestions could not be loaded.";
  }
}

function aiWritingCellHtml(ai) {
  if (!ai || ai.aiWritingPercent === undefined || ai.aiWritingPercent === null) return "<span class='meta'>-</span>";
  const pct = Math.max(0, Math.min(100, Math.round(Number(ai.aiWritingPercent) || 0)));
  const tone = pct >= 60 ? "red" : (pct >= 30 ? "amber" : "green");
  const label = pct >= 60 ? "High" : (pct >= 30 ? "Medium" : "Low");
  return `<div class="ai-meter tone-${tone}" title="Estimate only: AI-writing detection is not proof. Check by talking to the student.">
      <div class="ai-meter-bar"><span style="width:${pct}%"></span></div>
      <strong>${pct}%</strong> <span class="meta">${label}</span>
    </div>
    ${ai.aiWritingSignals ? `<details><summary class="small">Why</summary><p class="small">${escapeHtml(ai.aiWritingSignals)}</p></details>` : ""}`;
}

function aiCellHtml(submission, ai, total) {
  if (!submission.fileId) return "<span class='meta'>Not available for this upload</span>";
  if (!ai) {
    return `<button data-ai-grade="${submission.id}" type="button">AI suggest</button>`;
  }
  const statusIcon = { done: "✓", partly: "~", missing: "✗" };
  const notes = (ai.aiTaskNotes || [])
    .map((t) => `<li>${statusIcon[t.status] || "•"} ${escapeHtml(t.task)}${t.note ? ` — <span class="meta">${escapeHtml(t.note)}</span>` : ""}</li>`)
    .join("");
  return `<strong>${escapeHtml(String(ai.aiSuggestedMarks))} / ${escapeHtml(String(ai.aiTotalMarks || total))}</strong>
    ${ai.aiConcerns ? `<p class="danger small">Check: ${escapeHtml(ai.aiConcerns)}</p>` : ""}
    ${notes ? `<details><summary>Task notes</summary><ul class="small">${notes}</ul></details>` : ""}
    <button data-ai-grade="${submission.id}" type="button" class="btn-soft small" title="Ask Claude again">Re-run</button>`;
}

async function requestAiGrade(submissionId) {
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw new Error("You are signed out. Reload the page and sign in again.");
  const res = await fetch("/api/grade", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ submissionId }),
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    // non-JSON error page
  }
  if (!res.ok) throw new Error(body.error || `AI marking failed (HTTP ${res.status}).`);
  return body.review;
}

async function renderAssignments(reload = true) {
  if (reload) {
    const [subs, enr] = await Promise.all([fetchMine("assignmentSubmissions"), fetchMine("enrollments"), loadAiReviews(), loadAssignmentKeys()]);
    state.submissions = subs;
    state.enrollments = enr;
  }
  const submissions = state.submissions;
  const enrollments = state.enrollments;
  renderAssignmentClassFilterControls(submissions, enrollments);
  const listEl = qs("#assignmentsList");
  const a = state.assignments.find((x) => x.id === state.assignmentNumberFilter);
  if (!a) {
    listEl.innerHTML = "";
    return;
  }
  const className = state.classes.find((c) => c.id === a.classId)?.name || a.classId;
  const subs = submissions
    .filter((s) => s.assignmentId === a.id)
    .sort((x, y) => String(x.studentRollNo || "").localeCompare(String(y.studentRollNo || "")));
  const classEnrollments = enrollments.filter((e) => e.classId === a.classId);
  const submittedKeys = new Set(subs.map((s) => s.studentKey || studentKey(s.studentRollNo, s.studentName)));
  const unsubmitted = classEnrollments
    .filter((e) => !submittedKeys.has(studentKey(e.rollNo, e.studentName)))
    .sort((x, y) => String(x.rollNo || "").localeCompare(String(y.rollNo || "")));
  const downloadableCount = subs.filter((s) => s.fileUrl || s.fileId).length;
  const total = Number(a.totalMarks) || 20;
  const needAi = subs.filter((s) => s.fileId && s.status !== "reviewed" && !state.aiReviews[s.id]).length;
  const aiWaiting = subs.filter((s) => s.status !== "reviewed" && state.aiReviews[s.id]).length;
  const returnedCount = subs.filter((s) => s.status === "reviewed").length;
  const due = toDateValue(a.deadline);

  const reviewRows = subs.map((s) => {
    const ai = state.aiReviews[s.id];
    const returned = s.status === "reviewed";
    // Before the mark is returned, prefill the editable fields with the AI suggestion.
    const gradeValue = returned ? (s.grade ?? "") : (ai ? ai.aiSuggestedMarks : (s.grade ?? ""));
    const feedbackValue = returned ? (s.feedback || "") : (ai ? ai.aiFeedback || "" : (s.feedback || ""));
    const statusBadge = returned
      ? "<span class='status-badge tone-green'>Returned</span>"
      : (s.aiStatus === "provisional"
        ? "<span class='status-badge tone-blue' title='The student can see this AI mark as provisional until you return the final mark.'>AI marked · provisional</span>"
        : (ai ? "<span class='status-badge tone-blue'>AI suggested</span>" : "<span class='status-badge tone-amber'>To mark</span>"));
    const href = s.fileUrl || (s.fileId ? `./file.html?id=${encodeURIComponent(s.fileId)}&name=${encodeURIComponent(s.fileName || "download")}` : "#");
    return `<tr>
      <td><strong>${escapeHtml(s.studentName)}</strong><br><span class="meta">${escapeHtml(s.studentRollNo || "")}</span><br><span class="meta small">${fmtDate(s.submittedAt)}</span></td>
      <td><a class="ws-link" href="${href}" target="_blank" rel="noopener"><i class="bi bi-file-earmark-arrow-down" aria-hidden="true"></i> ${escapeHtml(s.fileName || "Download")}</a></td>
      <td>${statusBadge}</td>
      <td>${aiCellHtml(s, ai, total)}</td>
      <td>${aiWritingCellHtml(ai)}</td>
      <td class="nowrap"><input data-grade="${s.id}" data-total="${total}" type="number" min="0" max="${total}" step="0.5" value="${escapeHtml(String(gradeValue))}" /> / ${total}</td>
      <td><textarea data-feedback="${s.id}" rows="3">${escapeHtml(feedbackValue)}</textarea></td>
      <td><button data-save-review="${s.id}" type="button" class="ws-btn ${returned ? "" : "ws-btn-primary"}">${returned ? "Update" : "Return"}</button></td>
    </tr>`;
  }).join("");

  const dueText = due ? due.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "-";
  listEl.innerHTML = `<article class="ws-detail">
    <header class="ws-detail-head">
      <div>
        <p class="ws-eyebrow">Assignment ${escapeHtml(String(a.assignmentNumber))} · ${escapeHtml(className)}</p>
        <h3>${escapeHtml(a.title)}</h3>
        <p class="meta"><i class="bi bi-calendar-event" aria-hidden="true"></i> Due ${escapeHtml(dueText)} · ${total} marks</p>
      </div>
      <div class="ws-actions">
        <button data-ai-grade-all="${a.id}" type="button" class="ws-btn ws-btn-primary" ${needAi ? "" : "disabled"} title="Claude suggests a mark and feedback. Nothing reaches students until you click Return."><i class="bi bi-stars" aria-hidden="true"></i> AI-mark new (${needAi})</button>
        <button data-bulk-download-assignment="${a.id}" type="button" class="ws-btn" ${downloadableCount ? "" : "disabled"}><i class="bi bi-file-zip" aria-hidden="true"></i> Download all (${downloadableCount})</button>
        <button data-del-assignment="${a.id}" type="button" class="ws-btn ws-btn-danger"><i class="bi bi-trash" aria-hidden="true"></i> Delete</button>
      </div>
    </header>
    ${statTilesHtml([
      { label: "Enrolled", value: classEnrollments.length },
      { label: "Submitted", value: subs.length, tone: "blue" },
      { label: "Not submitted", value: unsubmitted.length, tone: unsubmitted.length ? "amber" : "" },
      { label: "AI suggested", value: aiWaiting, tone: "violet" },
      { label: "Returned", value: returnedCount, tone: "green" },
    ])}
    ${a.description ? `<details class="ws-section"><summary>Tasks and what to submit</summary><div class="assignment-brief">${escapeHtml(a.description).replace(/\n/g, "<br>")}</div></details>` : ""}
    <details class="ws-section">
      <summary>Model answer / marking guide <span class="status-badge ${state.assignmentKeys[a.id]?.modelAnswer ? "tone-green" : "tone-amber"}">${state.assignmentKeys[a.id]?.modelAnswer ? "Added" : "Not added"}</span> <span class="meta">teacher only</span></summary>
      <p class="meta small">AI uses this as the reference for marking. Students who answer correctly in their own words or from other sources still get full credit.</p>
      <textarea data-model-answer="${a.id}" rows="8" class="ws-textarea" placeholder="Key points, expected outputs, marks per task">${escapeHtml(state.assignmentKeys[a.id]?.modelAnswer || "")}</textarea>
      <div class="ws-form-actions"><button type="button" class="ws-btn ws-btn-primary" data-save-model-answer="${a.id}"><i class="bi bi-save" aria-hidden="true"></i> Save model answer</button></div>
    </details>
    <h4 class="ws-section-title">Submissions</h4>
    ${subs.length
      ? `<div class="table-wrap ws-table"><table><thead><tr><th>Student</th><th>File</th><th>Status</th><th>AI suggestion</th><th title="Claude's estimate of how much of the work looks AI-generated. An indicator, not proof.">AI-written estimate</th><th>Mark</th><th>Feedback to student</th><th></th></tr></thead><tbody>${reviewRows}</tbody></table></div>`
      : "<p class='ws-empty'>No submissions yet.</p>"}
    <details class="ws-section">
      <summary>Not submitted (${unsubmitted.length})</summary>
      ${unsubmitted.length
        ? `<ul class="name-grid">${unsubmitted.map((e) => `<li><span>${escapeHtml(e.studentName)}</span><span class="meta">${escapeHtml(e.rollNo)}</span></li>`).join("")}</ul>`
        : "<p class='ok'>Everyone enrolled has submitted.</p>"}
    </details>
  </article>`;
}

async function deleteFirestorePayload(fileId) {
  const safeId = String(fileId || "").trim();
  if (!safeId) return;
  const chunkSnap = await getDocs(collection(db, "filePayloads", safeId, "chunks"));
  for (const chunk of chunkSnap.docs) {
    await deleteDoc(doc(db, "filePayloads", safeId, "chunks", chunk.id));
  }
  await deleteDoc(doc(db, "filePayloads", safeId));
}

async function renderEvaluationStats(reload = true) {
  if (reload) state.evaluations = await fetchMine("evaluations");
  const evaluations = state.evaluations
    .slice()
    .sort((a, b) => (b.submittedAt?.seconds || 0) - (a.submittedAt?.seconds || 0));
  const evaluationsByClass = new Map();
  evaluations.forEach((row) => {
    const key = row.classId;
    if (!evaluationsByClass.has(key)) evaluationsByClass.set(key, []);
    evaluationsByClass.get(key).push({
      id: row.id,
      text: String(row.comment || "").trim(),
      name: row.anonymous ? "Anonymous" : (row.studentName || "Student"),
      submittedAt: row.submittedAt,
    });
  });

  renderEvaluationClassFilterControls();
  const filteredStats = state.evalStats.filter((s) => !state.evaluationClassFilter || s.classId === state.evaluationClassFilter);
  qs("#evaluationStatsList").innerHTML = filteredStats
    .map((s) => {
      const className = state.classes.find((c) => c.id === s.classId)?.name || s.classId;
      const qEntries = Object.entries(s.questionTotals || {}).map(([k, v]) => `${k}: ${(v / (s.count || 1)).toFixed(2)}`);
      const entries = (evaluationsByClass.get(s.classId) || [])
        .sort((a, b) => (b.submittedAt?.seconds || 0) - (a.submittedAt?.seconds || 0))
        .map((c) => `<div class="inline-actions">
          <p class="meta"><strong>${escapeHtml(c.name)}:</strong> ${escapeHtml(c.text || "No comment")} | ${fmtDate(c.submittedAt)}</p>
          <button data-del-eval="${c.id}" type="button">Delete Evaluation</button>
        </div>`)
        .join("");
      return `<article class="item">
        <h4>${escapeHtml(className)}</h4>
        <p class="meta">Responses: ${s.count || 0}</p>
        <p>${escapeHtml(qEntries.join(" | "))}</p>
        <div>${entries || "<p class='meta'>No evaluations yet.</p>"}</div>
      </article>`;
    })
    .join("") || "<p>No evaluations for selected class.</p>";
}

async function deleteEvaluationAsTeacher(evaluationId) {
  const evaluationRef = doc(db, "evaluations", evaluationId);
  const evaluationSnap = await getDoc(evaluationRef);
  if (!evaluationSnap.exists()) return;
  const evaluation = evaluationSnap.data() || {};
  if (evaluation.teacherId !== state.me.uid) return;

  const classId = evaluation.classId;
  const statsRef = doc(db, "evaluationStats", classId);
  const statsSnap = await getDoc(statsRef);
  const stats = statsSnap.exists() ? (statsSnap.data() || {}) : null;
  const questionScores = evaluation.questionScores || {};
  const nextStats = {
    classId,
    teacherId: state.me.uid,
    count: 0,
    questionTotals: {},
    updatedAt: serverTimestamp(),
  };
  if (stats) {
    nextStats.count = Math.max(0, Number(stats.count || 0) - 1);
    const baseTotals = stats.questionTotals || {};
    for (const key of Object.keys(baseTotals)) {
      const remaining = Number(baseTotals[key] || 0) - Number(questionScores[key] || 0);
      if (remaining > 0) nextStats.questionTotals[key] = remaining;
    }
  }

  const batch = writeBatch(db);
  batch.delete(evaluationRef);
  batch.delete(doc(db, "evaluationAudits", evaluationId));
  batch.set(statsRef, nextStats, { merge: true });
  await batch.commit();
}

function renderAnnouncements() {
  qs("#announcementList").innerHTML = state.announcements
    .map((a) => {
      const className = state.classes.find((c) => c.id === a.classId)?.name || a.classId;
      return `<article class="item"><h4>${escapeHtml(a.title)}</h4><p>${escapeHtml(a.body)}</p><p class="meta">${escapeHtml(className)} | ${fmtDate(a.createdAt)}</p></article>`;
    })
    .join("") || "<p>No announcements yet.</p>";
}

function wireQuizFormAutosave() {
  ["#quizClassId", "#quizNumber", "#quizTitle", "#quizDuration", "#quizAttemptLimit", "#quizAntiCheatLimit"].forEach((id) => {
    qs(id).addEventListener("input", scheduleDraftAutosave);
    qs(id).addEventListener("change", scheduleDraftAutosave);
  });
  qs("#quizAntiCheat").addEventListener("change", scheduleDraftAutosave);
  wireQuizTimes();
}

// Asks before publishing, inside the page. The browser's own confirm() box is cancelled
// without being shown in some embedded browsers, which made Publish do nothing there.
// Resolves to { antiCheatEnabled } or to null when the teacher cancels.
async function askPublishQuiz(draft) {
  let antiCheatEnabled = draft?.antiCheatEnabled !== false;
  const onChange = (e) => { if (e.target?.id === "publishAntiCheat") antiCheatEnabled = e.target.checked; };
  document.addEventListener("change", onChange, true);
  try {
    const klass = state.classes.find((c) => c.id === draft?.classId);
    const count = (draft?.questions || []).length;
    const minutes = Math.max(1, Number(draft?.durationMin || 1));
    const needed = timeNeeded(draft?.questions || [], draft).minutes;
    const times = questionTimesText(draft);
    const what = [draft?.title || `Quiz ${draft?.quizNumber || ""}`.trim(), klass?.name, `${count} question${count === 1 ? "" : "s"}`].filter(Boolean);
    const ok = await confirmDialog({
      title: "Publish this quiz?",
      body: `<p><strong>${escapeHtml(what[0])}</strong>${what.slice(1).map((t) => ` · ${escapeHtml(t)}`).join("")}</p>
        <p>The timer starts for <strong>every student at once</strong> when you press Publish. The quiz closes for the whole class after <strong>${minutes} minute${minutes === 1 ? "" : "s"}</strong>, also for students who opened it late or not at all.</p>
        ${times ? `<p>Question timer: <strong>${escapeHtml(times)}</strong>.</p>` : ""}
        ${needed > minutes ? `<p class="ws-note">The questions can take up to ${needed} minutes, but the quiz lasts ${minutes}. Give it a longer time if every student should reach the last question.</p>` : ""}
        <label class="quiz-checkbox-row"><input id="publishAntiCheat" type="checkbox" ${antiCheatEnabled ? "checked" : ""} /> Anti-cheat on (tab switch / copy-paste protection)</label>`,
      okText: "Publish",
    });
    return ok ? { antiCheatEnabled } : null;
  } finally {
    document.removeEventListener("change", onChange, true);
  }
}

async function publishDraft(draftId, { antiCheatEnabled } = {}) {
  try {
    const d = state.quizDrafts.find((x) => x.id === draftId);
    if (!d) {
      throw new Error("Draft not found.");
    }
    validateQuestions((d.questions || []).map(normalizeQuestion), { strict: true });
    const existing = state.quizzes.find((q) => q.classId === d.classId && Number(q.quizNumber) === Number(d.quizNumber));
    const payload = {
      teacherId: state.me.uid,
      classId: d.classId,
      quizNumber: d.quizNumber,
      title: d.title,
      durationMin: d.durationMin,
      attemptLimit: d.attemptLimit || 1,
      antiCheatEnabled: antiCheatEnabled !== undefined ? !!antiCheatEnabled : d.antiCheatEnabled !== false,
      antiCheatLimit: Math.max(1, Math.min(10, Number(d.antiCheatLimit || 3))),
      mcqTimeSec: mcqSecondsOf(d),
      sqTimeSec: sqSecondsOf(d),
      questions: (d.questions || []).map(normalizeQuestion),
      scheduledDate: d.scheduledDate || "",
      status: "published",
      acceptingAttempts: true,
      startedAt: serverTimestamp(),
      publishedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await saveQuiz(existing?.id || "", payload);
    await deleteDoc(doc(db, "quizDrafts", draftId));
    setDraftStatus("✓ Draft published successfully.");
  } catch (err) {
    console.error("Publish draft error:", err);
    const errorMsg = err.message || err.code || "Unknown error";
    setDraftStatus(`✗ Publish failed: ${errorMsg}`);
    notify(`Failed to publish draft: ${errorMsg}\n\nCheck browser console for details.`);
    throw err;
  }
}

function resetQuizEditor() {
  qs("#quizForm").reset();
  qs("#quizId").value = "";
  qs("#quizDraftId").value = "";
  qs("#quizAttemptLimit").value = "1";
  qs("#quizAntiCheat").checked = true;
  qs("#quizAntiCheatLimit").value = "3";
  openTimesAndQuestions({}); // a new quiz: 60 seconds for an MCQ, no questions
  state.activeQuestionIndex = 0;
  state.draftDirty = false;
  state.lastDraftHash = "";
  renderQuestionBuilder();
  setDraftStatus("");
}

// Create (or reuse) a student's login and enroll them in one class.
// Used by both CSV upload and the manual "Add one student" form.
async function enrollStudentInClass({ classId, rollNo, name, password = "" }) {
  const cleanRoll = String(rollNo || "").trim();
  const cleanName = String(name || "").trim().replace(/\s+/g, " ");
  if (!classId) throw new Error("Select a class first.");
  if (!cleanRoll || !cleanName) throw new Error("Roll number and name are required.");
  const selectedClass = state.classes.find((c) => c.id === classId);
  const studentId = studentIdFromRoll(cleanRoll);
  await setDoc(doc(db, "students", studentId), {
    rollNo: cleanRoll,
    name: cleanName,
    nameLower: cleanName.toLowerCase(),
  }, { merge: true });
  const account = await provisionStudentAccount({
    studentId,
    rollNo: cleanRoll,
    name: cleanName,
    password: String(password || "").trim(),
    changedByRole: "teacher",
    changedById: state.me.uid,
    mustChangePassword: true,
  });
  await setDoc(doc(db, "enrollments", `${classId}_${studentId}`), {
    classId,
    className: selectedClass?.name || "",
    subject: selectedClass?.subject || "",
    teacherId: state.me.uid,
    studentId,
    rollNo: cleanRoll,
    studentName: cleanName,
    createdAt: serverTimestamp(),
  });
  return {
    credential: {
      className: selectedClass?.name || "",
      studentName: cleanName,
      rollNo: cleanRoll,
      password: account.password,
    },
  };
}

function wireStaticEvents() {
  qs("#logoutBtn").addEventListener("click", async () => {
    await logoutStaff();
    window.location.href = "./index.html";
  });
  qs("#downloadEnrollCredentialsBtn")?.addEventListener("click", downloadEnrollCredentialsCsv);
  const setAssignmentCreateOpen = (open) => {
    qs("#assignmentCreatePanel")?.classList.toggle("hidden", !open);
    qs("#toggleAssignmentCreate")?.setAttribute("aria-expanded", String(open));
    if (open && state.assignmentClassFilter) qs("#assignmentClassId").value = state.assignmentClassFilter;
  };
  qs("#toggleAssignmentCreate")?.addEventListener("click", () => {
    setAssignmentCreateOpen(qs("#assignmentCreatePanel")?.classList.contains("hidden"));
  });
  qs("#cancelAssignmentCreate")?.addEventListener("click", () => setAssignmentCreateOpen(false));
  qs("#newQuizBtn")?.addEventListener("click", () => {
    resetQuizEditor();
    if (state.quizLibClass) qs("#quizClassId").value = state.quizLibClass;
    qs("#quiz-builder-tab")?.click();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  qs("#lectureFiles")?.addEventListener("change", updateLectureFileSummary);
  qs("#helpingFiles")?.addEventListener("change", updateHelpingFileSummary);

  qs("#classForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = qs("#className").value.trim();
    const subject = qs("#classSubject").value.trim();
    const semester = qs("#semester").value.trim();
    if (!name || !subject || !semester) {
      setClassEnrollMsg("Class name, subject, and semester are required.");
      return;
    }
    try {
      await addDoc(collection(db, "classes"), {
        teacherId: state.me.uid,
        teacherName: state.me.name,
        name,
        subject,
        semester,
        createdAt: serverTimestamp(),
      });
      e.target.reset();
      await refreshData();
      setClassEnrollMsg(`Class created: ${name} - ${subject} (${semester})`);
    } catch (err) {
      setClassEnrollMsg(err.message || "Failed to create class.");
    }
  });

  qs("#manualEnrollForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const classId = qs("#manualEnrollClassId").value;
    const rollNo = qs("#manualRollNo").value;
    const name = qs("#manualName").value;
    const password = qs("#manualPassword").value;
    const btn = e.target.querySelector('button[type="submit"]');
    if (!classId) return setClassEnrollMsg("Select a class first.");
    const studentId = studentIdFromRoll(String(rollNo).trim());
    btn.disabled = true;
    try {
      const existing = await getDoc(doc(db, "enrollments", `${classId}_${studentId}`));
      if (existing.exists()) {
        setClassEnrollMsg(`${String(rollNo).trim()} is already enrolled in this class.`);
        return;
      }
      setClassEnrollMsg("Adding student...");
      const { credential } = await enrollStudentInClass({ classId, rollNo, name, password });
      // Keep the manual additions of this session together so they can be downloaded as one CSV.
      if (!state.manualEnrollMode) {
        state.lastEnrollCredentials = [];
        state.manualEnrollMode = true;
      }
      state.lastEnrollCredentials = [...state.lastEnrollCredentials, credential];
      renderEnrollCredentials();
      qs("#enrollCredentialsPanel")?.setAttribute("open", "");
      qs("#manualRollNo").value = "";
      qs("#manualName").value = "";
      qs("#manualPassword").value = "";
      setClassEnrollMsg(`Added ${credential.studentName} (${credential.rollNo}) to ${credential.className}. Login password: ${credential.password}`);
      await refreshData();
    } catch (err) {
      setClassEnrollMsg(err.message || "Could not add the student.");
    } finally {
      btn.disabled = false;
    }
  });

  qs("#csvEnrollForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const classId = qs("#enrollClassId").value;
    const file = qs("#csvFile").files[0];
    if (!classId) {
      setClassEnrollMsg("Select a class first.");
      return;
    }
    if (!file) {
      setClassEnrollMsg("Select a CSV file first.");
      return;
    }
    try {
      const text = await file.text();
      const rows = parseCSV(text);
      if (!rows.length) {
        setClassEnrollMsg("CSV is empty or invalid.");
        return;
      }
      const selectedClass = state.classes.find((c) => c.id === classId);
      let enrolled = 0;
      const credentials = [];
      const failed = [];
      for (const row of rows) {
        const rollNo = row.rollno || row.roll_no || row.roll || row["roll number"] || "";
        const name = row.name || row.student || "";
        const rawPassword = row.password || row.pass || row["login password"] || "";
        if (!rollNo || !name) continue;
        try {
          const result = await enrollStudentInClass({ classId: selectedClass?.id || classId, rollNo, name, password: rawPassword });
          credentials.push(result.credential);
          enrolled += 1;
        } catch (err) {
          failed.push(`${String(rollNo).trim()}: ${err.message || err}`);
        }
      }
      state.manualEnrollMode = false;
      state.lastEnrollCredentials = credentials;
      renderEnrollCredentials();
      e.target.reset();
      setClassEnrollMsg(
        `Enrollment upload complete. ${enrolled} student(s) processed.`
        + (failed.length ? ` ${failed.length} failed: ${failed.join("; ")}` : " Student logins are ready.")
      );
    } catch (err) {
      setClassEnrollMsg(err.message || "Enrollment upload failed.");
    }
  });

  qs("#lectureForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const lectureId = qs("#lectureId").value;
    const classId = qs("#lectureClassId").value;
    const title = qs("#lectureTitle").value.trim();
    const date = qs("#lectureDate").value;
    const videoLink = qs("#lectureVideo").value.trim();
    const files = Array.from(qs("#lectureFiles").files || []);
    const uploadBtn = qs("#uploadLectureBtn");
    const uploaded = [];
    let lectureSaved = false;

    if (!classId || !title || !date) {
      setLectureUploadMsg("Select a class and enter the lecture title and date.", "danger");
      return;
    }
    const oversized = files.find((file) => file.size > MAX_LECTURE_FILE_BYTES);
    if (oversized) {
      setLectureUploadMsg(`${oversized.name} is ${formatFileSize(oversized.size)}. Maximum size is 10MB per file.`, "danger");
      return;
    }

    const originalButtonText = uploadBtn.textContent;
    uploadBtn.disabled = true;
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        uploadBtn.textContent = `Uploading ${index + 1}/${files.length}...`;
        setLectureUploadMsg(`Uploading ${file.name} (${formatFileSize(file.size)})...`);
        let storageError = null;
        let storageRef = null;
        try {
          const token = `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
          storageRef = ref(storage, `teachers/${state.me.uid}/classes/${classId}/lectures/${token}_${safeStorageFileName(file.name)}`);
          await uploadLectureFileToStorage(storageRef, file, (percent) => {
            uploadBtn.textContent = `Uploading ${index + 1}/${files.length} (${percent}%)`;
            setLectureUploadMsg(`Uploading ${file.name}: ${percent}%`);
          });
          const url = await promiseWithTimeout(
            getDownloadURL(storageRef),
            Math.min(15000, lectureUploadIdleTimeout(file)),
            "Download URL request"
          );
          uploaded.push({ name: file.name, url, path: storageRef.fullPath, type: file.type || "application/octet-stream", size: file.size, source: "storage" });
        } catch (error) {
          storageError = error;
          if (storageRef) await deleteObject(storageRef).catch(() => {});
          setLectureUploadMsg(`${file.name}: Firebase Storage was unavailable; trying the secure backup upload...`);
          try {
            const firestoreFile = await uploadFileToFirestore(file, {
              module: "lecture",
              teacherId: state.me.uid,
              classId,
            });
            uploaded.push(firestoreFile);
          } catch (fallbackError) {
            throw new Error(`Could not upload ${file.name}. Storage: ${uploadErrorText(storageError)} Backup: ${uploadErrorText(fallbackError)}`);
          }
        }
      }

      const previous = lectureId ? state.lectures.find((lecture) => lecture.id === lectureId) : null;
      const lectureNumber = previous?.classId === classId
        ? Number(previous.lectureNumber || previous.displayLectureNumber || nextLectureNumber(classId, lectureId))
        : nextLectureNumber(classId, lectureId);

      uploadBtn.textContent = lectureId ? "Updating lecture..." : "Saving lecture...";
      setLectureUploadMsg(`${lectureId ? "Updating" : "Saving"} lecture details...`);
      if (lectureId) {
        await updateDoc(doc(db, "lectures", lectureId), {
          classId,
          lectureNumber,
          title,
          date,
          videoLink,
          files: [...(previous?.files || []), ...uploaded],
          updatedAt: serverTimestamp(),
        });
      } else {
        await addDoc(collection(db, "lectures"), {
          teacherId: state.me.uid,
          classId,
          lectureNumber,
          title,
          date,
          videoLink,
          files: uploaded,
          createdAt: serverTimestamp(),
        });
      }
      lectureSaved = true;

      e.target.reset();
      qs("#lectureId").value = "";
      uploadBtn.textContent = "Upload Lecture";
      updateLectureFileSummary();
      setLectureUploadMsg("Refreshing lecture list...");
      await refreshLecturesOnly();
      setLectureUploadMsg(`Lecture ${lectureNumber} ${lectureId ? "updated" : "uploaded"} successfully${uploaded.length ? ` with ${uploaded.length} file(s)` : ""}.`, "ok");
    } catch (error) {
      if (!lectureSaved) {
        for (const file of uploaded) {
          if (file.path) await deleteObject(ref(storage, file.path)).catch(() => {});
          if (file.fileId) await deleteFirestorePayload(file.fileId).catch(() => {});
        }
      }
      console.error("Lecture upload failed:", error);
      setLectureUploadMsg(
        lectureSaved
          ? `Lecture saved, but the lecture list could not refresh: ${uploadErrorText(error)}`
          : uploadErrorText(error),
        "danger"
      );
    } finally {
      uploadBtn.disabled = false;
      if (uploadBtn.textContent.startsWith("Uploading")) uploadBtn.textContent = originalButtonText;
    }
  });

  qs("#helpingForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const helpingId = qs("#helpingId").value;
    const classId = qs("#helpingClassId").value;
    const title = qs("#helpingTitle").value.trim();
    const category = qs("#helpingCategory").value.trim();
    const link = qs("#helpingLink").value.trim();
    const description = qs("#helpingDescription").value.trim();
    const files = Array.from(qs("#helpingFiles").files || []);
    const uploadBtn = qs("#uploadHelpingBtn");
    const uploaded = [];
    let materialSaved = false;

    if (!classId || !title) {
      setHelpingUploadMsg("Select a class and enter the material title.", "danger");
      return;
    }
    const oversized = files.find((file) => file.size > MAX_HELPING_FILE_BYTES);
    if (oversized) {
      setHelpingUploadMsg(`${oversized.name} is ${formatFileSize(oversized.size)}. Maximum size is 15MB per file.`, "danger");
      return;
    }
    const previous = helpingId ? state.helpingMaterials.find((row) => row.id === helpingId) : null;
    if (!files.length && !link && !(previous?.files || []).length) {
      setHelpingUploadMsg("Attach at least one file or provide a reference link.", "danger");
      return;
    }

    const originalButtonText = uploadBtn.textContent;
    uploadBtn.disabled = true;
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        uploadBtn.textContent = `Uploading ${index + 1}/${files.length}...`;
        setHelpingUploadMsg(`Uploading ${file.name} (${formatFileSize(file.size)})...`);
        let storageError = null;
        let storageRef = null;
        try {
          const token = `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
          storageRef = ref(storage, `teachers/${state.me.uid}/classes/${classId}/helping/${token}_${safeStorageFileName(file.name)}`);
          await uploadLectureFileToStorage(storageRef, file, (percent) => {
            uploadBtn.textContent = `Uploading ${index + 1}/${files.length} (${percent}%)`;
            setHelpingUploadMsg(`Uploading ${file.name}: ${percent}%`);
          });
          const url = await promiseWithTimeout(
            getDownloadURL(storageRef),
            Math.min(15000, lectureUploadIdleTimeout(file)),
            "Download URL request"
          );
          uploaded.push({ name: file.name, url, path: storageRef.fullPath, type: file.type || "application/octet-stream", size: file.size, source: "storage" });
        } catch (error) {
          storageError = error;
          if (storageRef) await deleteObject(storageRef).catch(() => {});
          setHelpingUploadMsg(`${file.name}: Firebase Storage was unavailable; trying the secure backup upload...`);
          try {
            const firestoreFile = await uploadFileToFirestore(file, {
              module: "helpingMaterial",
              teacherId: state.me.uid,
              classId,
            });
            uploaded.push(firestoreFile);
          } catch (fallbackError) {
            throw new Error(`Could not upload ${file.name}. Storage: ${uploadErrorText(storageError)} Backup: ${uploadErrorText(fallbackError)}`);
          }
        }
      }

      uploadBtn.textContent = helpingId ? "Updating material..." : "Saving material...";
      setHelpingUploadMsg(`${helpingId ? "Updating" : "Saving"} helping material...`);
      if (helpingId) {
        await updateDoc(doc(db, "helpingMaterials", helpingId), {
          classId,
          title,
          category,
          description,
          link,
          files: [...(previous?.files || []), ...uploaded],
          updatedAt: serverTimestamp(),
        });
      } else {
        await addDoc(collection(db, "helpingMaterials"), {
          teacherId: state.me.uid,
          classId,
          title,
          category,
          description,
          link,
          files: uploaded,
          createdAt: serverTimestamp(),
        });
      }
      materialSaved = true;

      resetHelpingForm();
      setHelpingUploadMsg("Refreshing helping material list...");
      await refreshHelpingOnly();
      setHelpingUploadMsg(`Helping material ${helpingId ? "updated" : "uploaded"} successfully${uploaded.length ? ` with ${uploaded.length} file(s)` : ""}.`, "ok");
    } catch (error) {
      if (!materialSaved) {
        for (const file of uploaded) {
          if (file.path) await deleteObject(ref(storage, file.path)).catch(() => {});
          if (file.fileId) await deleteFirestorePayload(file.fileId).catch(() => {});
        }
      }
      console.error("Helping material upload failed:", error);
      setHelpingUploadMsg(
        materialSaved
          ? `Helping material saved, but the list could not refresh: ${uploadErrorText(error)}`
          : uploadErrorText(error),
        "danger"
      );
    } finally {
      uploadBtn.disabled = false;
      if (!materialSaved) uploadBtn.textContent = originalButtonText;
    }
  });

  qs("#addQuestionBtn").addEventListener("click", () => {
    const mode = qs("#currentQuestionMode")?.value === "theory" ? "theory" : "mcq";
    state.quizQuestions.push(normalizeQuestion({ type: mode }));
    state.activeQuestionIndex = state.quizQuestions.length - 1;
    renderQuestionBuilder();
    wireQuestionBuilderInputs();
    scheduleDraftAutosave();
  });

  qs("#cancelQuestionEditBtn").addEventListener("click", () => {
    state.activeQuestionIndex = Math.max(0, state.quizQuestions.length - 1);
    renderQuestionBuilder();
  });

  qs("#parsePasteBtn").addEventListener("click", () => {
    const text = qs("#mcqPasteInput").value;
    const parsed = parsePastedQuestions(text);
    if (!parsed.length) return notify("Could not parse pasted content. Keep one question block per paragraph.");
    state.quizQuestions.push(...parsed);
    state.activeQuestionIndex = state.quizQuestions.length - parsed.length;
    renderQuestionBuilder();
    wireQuestionBuilderInputs();
    scheduleDraftAutosave();
    setDraftStatus(`${parsed.length} question(s) pasted and added.`);
  });

  qs("#quizImportForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = qs("#quizImportFile").files?.[0];
    if (!file) return;
    const mode = qs("#quizImportMode").value;
    const text = await file.text();
    const rows = parseCSV(text);
    const toText = (v) => String(v ?? "").trim();
    const keyNorm = (k) => String(k ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const pickFromRow = (row, ...aliases) => {
      const normalizedEntries = Object.entries(row || {}).map(([k, v]) => [keyNorm(k), v]);
      const normalized = Object.fromEntries(normalizedEntries);
      for (const alias of aliases) {
        const normAlias = keyNorm(alias);
        let value = toText(normalized[normAlias]);
        if (!value) {
          const fuzzy = normalizedEntries.find(([k]) => k.startsWith(normAlias) || normAlias.startsWith(k));
          value = toText(fuzzy?.[1]);
        }
        if (value) return value;
      }
      return "";
    };
    const parseCorrectIndex = (raw, options) => {
      const value = toText(raw);
      if (!value) return 1;
      if (/^[A-Da-d]$/.test(value)) return (value.toUpperCase().charCodeAt(0) - 65) + 1;
      const withLetter = value.match(/\b([A-Da-d])\b/);
      if (withLetter) return (withLetter[1].toUpperCase().charCodeAt(0) - 65) + 1;
      const optionLetter = value.match(/(?:option|opt)\s*([A-Da-d])/i);
      if (optionLetter) return (optionLetter[1].toUpperCase().charCodeAt(0) - 65) + 1;
      const optionNumber = value.match(/(?:option|opt|index|idx)\s*([1-4])/i);
      if (optionNumber) return Number(optionNumber[1]);
      const digit = value.match(/[1-4]/);
      if (digit) return Number(digit[0]);
      const num = Number(value);
      if (Number.isInteger(num) && num >= 1 && num <= 4) return num;
      if (Number.isInteger(num) && num >= 0 && num <= 3) return num + 1;
      const byText = options.findIndex((o) => o && o.toLowerCase() === value.toLowerCase());
      return byText >= 0 ? byText + 1 : 1;
    };
    const inferType = (row, options, theoryAnswer) => {
      if (mode !== "mixed") return mode;
      const raw = pickFromRow(row, "type", "question type", "questiontype", "kind", "format").toLowerCase();
      if (/(theory|short|subjective|open|descriptive|long)/.test(raw)) return "theory";
      if (/(mcq|multiple)/.test(raw)) return "mcq";
      const hasAllOptions = options.every((o) => toText(o));
      if (!hasAllOptions && toText(theoryAnswer)) return "theory";
      return "mcq";
    };
    const imported = rows.map((r) => {
      const options = [
        pickFromRow(r, "option1", "option 1", "opt1", "a"),
        pickFromRow(r, "option2", "option 2", "opt2", "b"),
        pickFromRow(r, "option3", "option 3", "opt3", "c"),
        pickFromRow(r, "option4", "option 4", "opt4", "d"),
      ].map(toText);
      const theoryAnswer = pickFromRow(r, "theoryanswer", "theory answer", "shortanswer", "short answer", "answer", "modelanswer", "model answer");
      const type = inferType(r, options, theoryAnswer);
      return normalizeQuestion({
        type,
        promptHtml: pickFromRow(r, "prompt", "question", "question text", "questiontext", "text"),
        options,
        correctIndex: parseCorrectIndex(pickFromRow(
          r,
          "correctindex",
          "correct index",
          "correct",
          "correctoption",
          "correct option",
          "answerkey",
          "answer key",
          "answer",
        ), options),
        theoryAnswer,
        maxMarks: Number(pickFromRow(r, "marks", "maxmarks", "max marks", "points", "score")) || undefined,
      });
    }).filter((q) => {
      if (!q.promptHtml.trim()) return false;
      if (q.type === "mcq") {
        return q.options.every((o) => String(o || "").trim());
      }
      return true;
    });
    if (!imported.length) {
      notify("No valid questions found for selected format. Check CSV headers.");
      return;
    }
    state.quizQuestions.push(...imported);
    state.activeQuestionIndex = state.quizQuestions.length - imported.length;
    renderQuestionBuilder();
    wireQuestionBuilderInputs();
    scheduleDraftAutosave();
    setDraftStatus(`${imported.length} question(s) imported as ${mode.toUpperCase()}.`);
    e.target.reset();
  });

  qs("#quizForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const quizId = qs("#quizId").value;
    const payload = buildQuizPayload();
    validateQuestions(payload.questions, { strict: true });

    if (quizId) {
      const old = state.quizzes.find((q) => q.id === quizId);
      await saveQuiz(quizId, {
        ...payload,
        status: old?.status || "draft",
        acceptingAttempts: old?.acceptingAttempts || false,
        updatedAt: serverTimestamp(),
      });
      setDraftStatus("Quiz updated.");
      state.draftDirty = false;
      state.lastDraftHash = draftPayloadHash(payload);
    } else {
      const draftId = `${state.me.uid}_${payload.classId}_q${payload.quizNumber}`;
      await setDoc(doc(db, "quizDrafts", draftId), {
        ...payload,
        teacherId: state.me.uid,
        status: "draft",
        updatedAt: serverTimestamp(),
      }, { merge: true });
      qs("#quizDraftId").value = draftId;
      setDraftStatus("Draft saved.");
      state.draftDirty = false;
      state.lastDraftHash = draftPayloadHash(payload);
    }
    await refreshData();
  });

  wireQuizFormAutosave();

  // "Save as draft": the same action from the button beside the questions and the one at the end.
  const saveDraftButtons = qsa("[data-save-draft]");
  const paintSaveDraft = (mode) => saveDraftButtons.forEach((b) => {
    b.disabled = mode === "saving";
    b.classList.toggle("is-saved", mode === "saved");
    b.querySelector("i").className = mode === "saved" ? "bi bi-check-circle-fill" : mode === "saving" ? "bi bi-arrow-repeat" : "bi bi-floppy";
    b.querySelector("span").textContent = mode === "saved" ? "Saved as draft" : mode === "saving" ? "Saving..." : "Save as draft";
  });
  let saveDraftPaintTimer = null;
  // Writes what is in the builder to the draft now, also when nothing changed since the last
  // automatic save. Without internet the write waits in the page until the connection is back, so
  // stop waiting after 10 seconds: "waiting" means it is not on the server yet.
  function writeDraftNow() {
    clearTimeout(state.draftTimer);
    state.draftDirty = true;
    const write = autosaveDraft();
    const first = Promise.race([write.then(() => "saved"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 10000))]);
    return { write, first };
  }
  // What the builder still needs before it can be saved or published; shows it and says so.
  function builderGap(payload, then) {
    const missing = !payload.classId ? [`Choose a class first, then ${then}.`, "#quizClassId"]
      : !payload.quizNumber ? [`Choose the quiz number first, then ${then}.`, "#quizNumber"]
      : !payload.questions.length ? [`Add at least one question first, then ${then}.`, "#addQuestionBtn"] : null;
    if (!missing) return false;
    notify(missing[0], "info");
    qs(missing[1])?.scrollIntoView({ block: "center", behavior: "smooth" });
    qs(missing[1])?.focus({ preventScroll: true });
    return true;
  }
  async function saveDraftNow() {
    if (builderGap(buildQuizPayload(), "save the draft")) return false;
    clearTimeout(saveDraftPaintTimer);
    paintSaveDraft("saving");
    const done = async () => {
      await refreshData();
      setDraftStatus(`Saved as draft at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Students cannot see it until you publish.`);
      notify("Draft saved. Students cannot see it until you publish.", "ok");
      paintSaveDraft("saved");
      clearTimeout(saveDraftPaintTimer);
      saveDraftPaintTimer = setTimeout(() => paintSaveDraft("idle"), 2500);
    };
    try {
      const { write, first } = writeDraftNow();
      if ((await first) === "waiting") {
        paintSaveDraft("idle");
        setDraftStatus("No internet connection. The draft will be saved when the connection is back. Keep this page open.");
        notify("No internet connection. The draft will be saved when the connection is back. Keep this page open.", "info");
        write.then(done).catch(() => setDraftStatus("The draft was not saved."));
        return false;
      }
      await done();
      return true;
    } catch (err) {
      paintSaveDraft("idle");
      setDraftStatus("The draft was not saved.");
      notify(/network|offline|unavailable|Failed to fetch/i.test(`${err?.code || ""} ${err?.message || ""}`)
        ? "The draft was not saved. Check your internet connection and try again."
        : `The draft was not saved. ${err?.message || ""}`.trim(), "bad");
      return false;
    }
  }
  saveDraftButtons.forEach((b) => b.addEventListener("click", () => { saveDraftNow(); }));

  qs("#loadDraftBtn").addEventListener("click", () => {
    const classId = qs("#quizClassId").value;
    const quizNumber = Number(qs("#quizNumber").value);
    const draft = state.quizDrafts.find((d) => d.classId === classId && Number(d.quizNumber) === quizNumber);
    if (!draft) return notify("No draft found for selected class/quiz.");
    qs("#quizDraftId").value = draft.id;
    qs("#quizTitle").value = draft.title || "";
    qs("#quizDuration").value = draft.durationMin || 10;
    qs("#quizAttemptLimit").value = draft.attemptLimit || 1;
    qs("#quizAntiCheat").checked = draft.antiCheatEnabled !== false;
    qs("#quizAntiCheatLimit").value = draft.antiCheatLimit || 3;
    openTimesAndQuestions(draft);
    state.activeQuestionIndex = 0;
    state.draftDirty = false;
    state.lastDraftHash = draftPayloadHash(buildQuizPayload());
    renderQuestionBuilder();
    wireQuestionBuilderInputs();
    setDraftStatus("Draft loaded.");
  });

  qs("#publishCurrentDraftBtn").addEventListener("click", async () => {
    const btn = qs("#publishCurrentDraftBtn");
    const label = btn.innerHTML;
    try {
      // Publish what is on the screen now: changes that are not in the draft yet are saved first.
      const onScreen = buildQuizPayload();
      if (onScreen.classId && onScreen.quizNumber && onScreen.questions.length && (state.draftDirty || qs("#quizDraftId").value)) {
        btn.disabled = true;
        btn.textContent = "Saving...";
        const { write, first } = writeDraftNow();
        if ((await first) === "waiting") {
          write.catch(() => {});
          notify("No internet connection. The quiz was not published. Your changes will be saved as a draft when the connection is back.", "bad");
          return;
        }
        await refreshData();
        btn.innerHTML = label;
      }
      const draftId = qs("#quizDraftId").value;
      let targetDraftId = draftId;

      if (!draftId) {
        const classId = qs("#quizClassId").value;
        const quizNumber = Number(qs("#quizNumber").value);
        const draft = state.quizDrafts.find((d) => d.classId === classId && Number(d.quizNumber) === quizNumber);
        if (!draft) {
          if (builderGap(onScreen, "publish the quiz")) return;
          throw new Error("No draft found to publish. Save the quiz as a draft first.");
        }
        targetDraftId = draft.id;
      }

      btn.disabled = true;
      const choice = await askPublishQuiz(state.quizDrafts.find((d) => d.id === targetDraftId));
      if (!choice) return;

      btn.textContent = "Publishing...";

      await publishDraft(targetDraftId, choice);
      await refreshData();

      notify("✓ Quiz published successfully!");
    } catch (err) {
      console.error("Error publishing draft:", err);
      notify(err.message || "Failed to publish draft. Check console for details.");
    } finally {
      btn.disabled = false;
      btn.innerHTML = label;
    }
  });

  qs("#deleteCurrentDraftBtn").addEventListener("click", async () => {
    const draftId = qs("#quizDraftId").value;
    if (draftId) {
      await deleteDoc(doc(db, "quizDrafts", draftId));
      resetQuizEditor();
      await refreshData();
      return;
    }
    const classId = qs("#quizClassId").value;
    const quizNumber = Number(qs("#quizNumber").value);
    const draft = state.quizDrafts.find((d) => d.classId === classId && Number(d.quizNumber) === quizNumber);
    if (!draft) return notify("No draft found to delete.");
    await deleteDoc(doc(db, "quizDrafts", draft.id));
    resetQuizEditor();
    await refreshData();
  });

  qs("#archiveCurrentQuizBtn").addEventListener("click", async () => {
    const classId = qs("#quizClassId").value;
    const quizNumber = Number(qs("#quizNumber").value);
    const quiz = state.quizzes.find((q) => q.classId === classId && Number(q.quizNumber) === quizNumber);
    if (!quiz) return notify("No saved quiz found to archive.");
    await updateDoc(doc(db, "quizzes", quiz.id), {
      status: "archived",
      acceptingAttempts: false,
      archivedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await refreshData();
  });

  qs("#restoreCurrentQuizBtn").addEventListener("click", async () => {
    const classId = qs("#quizClassId").value;
    const quizNumber = Number(qs("#quizNumber").value);
    const quiz = state.quizzes.find((q) => q.classId === classId && Number(q.quizNumber) === quizNumber && q.status === "archived");
    if (!quiz) return notify("No archived quiz found to restore.");
    await updateDoc(doc(db, "quizzes", quiz.id), {
      status: "draft",
      updatedAt: serverTimestamp(),
    });
    await refreshData();
  });

  qs("#announcementForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    await addDoc(collection(db, "discussionThreads"), {
      classId: qs("#announcementClassId").value,
      title: qs("#announcementTitle").value.trim(),
      body: qs("#announcementBody").value.trim(),
      isAnnouncement: true,
      teacherId: state.me.uid,
      createdByRole: "teacher",
      createdByName: state.me.name,
      createdAt: serverTimestamp(),
    });
    e.target.reset();
    await refreshData();
  });

  qs("#quizPreviewClass").addEventListener("change", renderQuizPreview);
  qs("#quizPreviewSemester").addEventListener("change", renderQuizPreview);
}

function wireLectureEvents() {
  fresh("[data-edit-lecture]").forEach((btn) => {
    if (btn.dataset.lectureEventBound === "true") return;
    btn.dataset.lectureEventBound = "true";
    btn.addEventListener("click", () => {
      const row = state.lectures.find((x) => x.id === btn.dataset.editLecture);
      if (!row) return;
      qs("#lectureId").value = row.id;
      qs("#lectureClassId").value = row.classId;
      qs("#lectureTitle").value = row.title;
      qs("#lectureDate").value = row.date;
      qs("#lectureVideo").value = row.videoLink || "";
      qs("#uploadLectureBtn").textContent = "Update Lecture";
      setLectureUploadMsg(`Editing Lecture ${row.lectureNumber || row.displayLectureNumber || ""}. Choose additional files only if needed.`);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  fresh("[data-del-lecture]").forEach((btn) => {
    if (btn.dataset.lectureEventBound === "true") return;
    btn.dataset.lectureEventBound = "true";
    btn.addEventListener("click", async () => {
      const row = state.lectures.find((x) => x.id === btn.dataset.delLecture);
      if (!row) return;
      if (!confirm("Delete this lecture?")) return;
      for (const f of row.files || []) {
        if (f.path) await deleteObject(ref(storage, f.path)).catch(() => {});
        if (f.fileId) await deleteFirestorePayload(f.fileId).catch(() => {});
      }
      await deleteDoc(doc(db, "lectures", row.id));
      await refreshLecturesOnly();
    });
  });
}

function wireDynamicEvents() {
  fresh("[data-quiz-lib-class]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.quizLibClass = btn.dataset.quizLibClass || "";
      state.quizLibItem = "";
      renderQuizLibrary();
      wireDynamicEvents();
    });
  });

  fresh("[data-quiz-lib-item]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.quizLibItem = btn.dataset.quizLibItem || "";
      renderQuizLibrary();
      wireDynamicEvents();
    });
  });

  fresh("[data-quiz-analytics-class]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.analyticsClassFilter = btn.dataset.quizAnalyticsClass || "";
      state.analyticsQuizFilter = "";
      await renderQuizAnalytics(false);
      wireDynamicEvents();
    });
  });

  fresh("[data-quiz-review-class]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.reviewClassFilter = btn.dataset.quizReviewClass || "";
      state.reviewQuizFilter = "";
      await renderQuizAttemptReviews(false);
      wireDynamicEvents();
    });
  });

  fresh("[data-quiz-analytics-quiz]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.analyticsQuizFilter = btn.dataset.quizAnalyticsQuiz || "";
      await renderQuizAnalytics(false);
      wireDynamicEvents();
    });
  });

  fresh("[data-quiz-review-quiz]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.reviewQuizFilter = btn.dataset.quizReviewQuiz || "";
      await renderQuizAttemptReviews(false);
      wireDynamicEvents();
    });
  });

  fresh("[data-download-quiz-results]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const quizId = btn.dataset.downloadQuizResults;
      exportQuizAttemptsCsv({ quizId });
    });
  });

  fresh("[data-download-quiz-class-results]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const classId = btn.dataset.downloadQuizClassResults || "";
      exportQuizAttemptsCsv({ classId });
    });
  });

  fresh("[data-assignment-class-filter]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.assignmentClassFilter = btn.dataset.assignmentClassFilter || "";
      state.assignmentNumberFilter = "";
      await renderAssignments(false);
      wireDynamicEvents();
    });
  });

  fresh("[data-assignment-number-filter]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.assignmentNumberFilter = btn.dataset.assignmentNumberFilter || "";
      await renderAssignments(false);
      wireDynamicEvents();
    });
  });

  fresh("[data-evaluation-class-filter]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.evaluationClassFilter = btn.dataset.evaluationClassFilter || "";
      await renderEvaluationStats(false);
      wireDynamicEvents();
    });
  });

  fresh("[data-del-class]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const classId = btn.dataset.delClass;
      const klass = state.classes.find((c) => c.id === classId);
      if (!klass) return;
      if (!confirm(`Delete class "${klass.name}" and related data?`)) return;
      try {
        const [enrollSnap, lectureSnap, quizSnap, draftSnap, assignSnap] = await Promise.all([
          getDocs(query(collection(db, "enrollments"), where("classId", "==", classId), where("teacherId", "==", state.me.uid))),
          getDocs(query(collection(db, "lectures"), where("classId", "==", classId), where("teacherId", "==", state.me.uid))),
          getDocs(query(collection(db, "quizzes"), where("classId", "==", classId), where("teacherId", "==", state.me.uid))),
          getDocs(query(collection(db, "quizDrafts"), where("classId", "==", classId), where("teacherId", "==", state.me.uid))),
          getDocs(query(collection(db, "assignments"), where("classId", "==", classId), where("teacherId", "==", state.me.uid))),
        ]);
        for (const d of enrollSnap.docs) await deleteDoc(doc(db, "enrollments", d.id));
        for (const d of lectureSnap.docs) await deleteDoc(doc(db, "lectures", d.id));
        for (const d of quizSnap.docs) await deleteQuizAndKey(d.id);
        for (const d of draftSnap.docs) await deleteDoc(doc(db, "quizDrafts", d.id));
        for (const d of assignSnap.docs) await deleteDoc(doc(db, "assignments", d.id));
        await deleteDoc(doc(db, "classes", classId));
        setClassEnrollMsg(`Class deleted: ${klass.name}`);
        await refreshData();
      } catch (err) {
        setClassEnrollMsg(err.message || "Failed to delete class.");
      }
    });
  });

  wireLectureEvents();

  fresh("[data-edit-draft]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const d = state.quizDrafts.find((x) => x.id === btn.dataset.editDraft);
      if (!d) return;
      qs("#quizId").value = "";
      qs("#quizDraftId").value = d.id;
      qs("#quizClassId").value = d.classId;
      qs("#quizNumber").value = d.quizNumber;
      qs("#quizTitle").value = d.title || "";
      qs("#quizDuration").value = d.durationMin || 10;
      qs("#quizAttemptLimit").value = d.attemptLimit || 1;
      qs("#quizAntiCheat").checked = d.antiCheatEnabled !== false;
      qs("#quizAntiCheatLimit").value = d.antiCheatLimit || 3;
      openTimesAndQuestions(d);
      state.activeQuestionIndex = 0;
      state.draftDirty = false;
      state.lastDraftHash = draftPayloadHash(buildQuizPayload());
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      setDraftStatus("Draft loaded.");
      qs("#quiz-builder-tab")?.click();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  fresh("[data-publish-draft]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const label = btn.innerHTML;
      try {
        btn.disabled = true;
        const choice = await askPublishQuiz(state.quizDrafts.find((d) => d.id === btn.dataset.publishDraft));
        if (!choice) return;
        btn.textContent = "Publishing...";
        await publishDraft(btn.dataset.publishDraft, choice);
        await refreshData();
        notify("✓ Quiz published successfully!");
      } catch (err) {
        console.error("Error publishing draft:", err);
        notify(err.message || "Failed to publish quiz.");
      } finally {
        btn.disabled = false;
        btn.innerHTML = label;
      }
    });
  });

  fresh("[data-del-draft]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this draft?")) return;
      await deleteDoc(doc(db, "quizDrafts", btn.dataset.delDraft));
      await refreshData();
    });
  });

  fresh("[data-edit-quiz]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const row = state.quizzes.find((x) => x.id === btn.dataset.editQuiz);
      if (!row) return;
      // Without its key every MCQ would open with option A as the right one, and saving would keep that.
      if (row.keyMissing) return notify("The correct answers of this quiz could not be loaded, so it cannot be edited now. Reload the page and try again.", "bad");
      qs("#quizId").value = row.id;
      qs("#quizDraftId").value = "";
      qs("#quizClassId").value = row.classId;
      qs("#quizNumber").value = row.quizNumber;
      qs("#quizTitle").value = row.title;
      qs("#quizDuration").value = row.durationMin;
      qs("#quizAttemptLimit").value = row.attemptLimit || 1;
      qs("#quizAntiCheat").checked = row.antiCheatEnabled !== false;
      qs("#quizAntiCheatLimit").value = row.antiCheatLimit || 3;
      openTimesAndQuestions(row);
      state.activeQuestionIndex = 0;
      state.draftDirty = false;
      state.lastDraftHash = draftPayloadHash(buildQuizPayload());
      renderQuestionBuilder();
      wireQuestionBuilderInputs();
      setDraftStatus("Published quiz loaded for editing.");
      qs("#quiz-builder-tab")?.click();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  fresh("[data-toggle-publish]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = state.quizzes.find((x) => x.id === btn.dataset.togglePublish);
      if (!row) return;
      const nextStatus = row.status === "published" ? "draft" : "published";
      const update = {
        status: nextStatus,
        acceptingAttempts: nextStatus === "published",
        startedAt: nextStatus === "published" ? serverTimestamp() : null,
        updatedAt: serverTimestamp(),
      };
      if (nextStatus === "published") {
        const choice = await askPublishQuiz(row);
        if (!choice) return;
        update.antiCheatEnabled = choice.antiCheatEnabled;
      }
      await updateDoc(doc(db, "quizzes", row.id), update);
      await refreshData();
    });
  });

  fresh("[data-toggle-anticheat]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = state.quizzes.find((x) => x.id === btn.dataset.toggleAnticheat);
      if (!row) return;
      const next = !(row.antiCheatEnabled !== false);
      await updateDoc(doc(db, "quizzes", row.id), {
        antiCheatEnabled: next,
        updatedAt: serverTimestamp(),
      });
      await refreshData();
    });
  });

  fresh("[data-toggle-start]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = state.quizzes.find((x) => x.id === btn.dataset.toggleStart);
      if (!row) return;
      if (row.status !== "published") return notify("Publish quiz first.");
      const start = quizPhase(row) !== "live"; // stopped, or its time is over: start the timer again
      if (start) {
        const minutes = Math.max(1, Number(row.durationMin || 1));
        const ok = await confirmDialog({
          title: "Start this quiz now?",
          body: `<p><strong>${escapeHtml(row.title || "Quiz")}</strong></p>
            <p>The timer starts for the whole class now and the quiz closes after <strong>${minutes} minute${minutes === 1 ? "" : "s"}</strong>. Students who have already used their attempt cannot take it again.</p>`,
          okText: "Start the timer",
        });
        if (!ok) return;
      }
      await updateDoc(doc(db, "quizzes", row.id), {
        acceptingAttempts: start,
        startedAt: start ? serverTimestamp() : row.startedAt || null,
        updatedAt: serverTimestamp(),
      });
      await refreshData();
      notify(start ? "The timer has started for every student." : "Stopped. No more students can start this quiz.", "ok");
    });
  });

  fresh("[data-toggle-archive]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = state.quizzes.find((x) => x.id === btn.dataset.toggleArchive);
      if (!row) return;
      const archived = row.status === "archived";
      await updateDoc(doc(db, "quizzes", row.id), {
        status: archived ? "draft" : "archived",
        acceptingAttempts: false,
        archivedAt: archived ? null : serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await refreshData();
    });
  });

  fresh("[data-del-quiz]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this quiz?")) return;
      await deleteQuizAndKey(btn.dataset.delQuiz);
      await refreshData();
      resetQuizEditor();
    });
  });

  const redrawAttempts = async () => {
    await renderQuizAttemptReviews(false);
    await renderQuizAnalytics(false);
    wireDynamicEvents();
  };

  fresh("[data-view-attempt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.viewAttempt;
      const attempt = state.quizAttemptsReview.find((a) => a.id === id);
      const quiz = state.quizzes.find((q) => q.id === attempt?.quizId);
      const row = qs(`[data-attempt-row="${id}"]`);
      if (!attempt || !quiz || !row) return;
      if (state.attemptOpen.has(id)) state.attemptOpen.delete(id); else state.attemptOpen.add(id);
      qs(`[data-attempt-detail="${id}"]`)?.remove();
      row.outerHTML = attemptRowHtml(quiz, attempt);
      wireDynamicEvents();
      qs(`[data-attempt-row="${id}"] [data-view-attempt]`)?.focus({ preventScroll: true });
    });
  });

  // Marks typed for a student stay in the boxes when the list is redrawn (another student submits, a search).
  fresh("[data-review-attempt]").forEach((input) => {
    const { reviewAttempt: id, qi } = input.dataset;
    const typed = state.markDrafts.get(id)?.[qi];
    if (typed !== undefined) input.value = typed;
    input.addEventListener("input", () => {
      if (!state.markDrafts.has(id)) state.markDrafts.set(id, {});
      state.markDrafts.get(id)[qi] = input.value;
    });
  });

  fresh("#attemptSearch").forEach((input) => {
    let timer = null;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        state.attemptSearch = input.value;
        await renderQuizAttemptReviews(false);
        wireDynamicEvents();
        const again = qs("#attemptSearch");
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      }, 250);
    });
  });

  fresh("[data-unlock-attempt]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const attemptId = btn.dataset.unlockAttempt;
      const attempt = state.quizAttemptsReview.find((a) => a.id === attemptId);
      if (!attempt) return notify("Attempt not found.", "bad");
      const confirmed = confirm(
        `Let ${attempt.studentName} (${attempt.studentRollNo}) take this quiz again?\n\n` +
        `Their earlier answers stay saved. They get one more attempt, with ${Math.max(1, Number(state.quizzes.find((q) => q.id === attempt.quizId)?.durationMin || 1))} minutes from now.`
      );
      if (!confirmed) return;
      const original = btn.innerHTML;
      try {
        btn.disabled = true;
        btn.textContent = "Unlocking...";
        await updateDoc(doc(db, "quizAttempts", attemptId), {
          locked: false,
          unlockedAt: serverTimestamp(),
          unlockedBy: state.me.uid,
          unlockReason: attempt.locked ? "locked_attempt" : "extra_attempt_allowed",
        });
        Object.assign(attempt, { locked: false, unlockedAt: { seconds: Math.floor(Date.now() / 1000) }, unlockedBy: state.me.uid });
        await redrawAttempts();
        notify(`${attempt.studentName} can now take this quiz again.`, "ok");
      } catch (err) {
        console.error("Unlock error:", err);
        notify(`Could not unlock: ${err.message}`, "bad");
        btn.disabled = false;
        btn.innerHTML = original;
      }
    });
  });

  fresh("[data-ai-grade-attempt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const attemptId = btn.dataset.aiGradeAttempt;
      const attempt = state.quizAttemptsReview.find((a) => a.id === attemptId);
      const quiz = state.quizzes.find((q) => q.id === attempt?.quizId);
      if (!attempt || !quiz) return;
      const marks = aiGradeTheoryQuestions(attempt, quiz);
      qsa(`[data-review-attempt="${attemptId}"]`).forEach((el) => {
        const qi = Number(el.dataset.qi);
        if (marks[qi] != null) {
          el.value = marks[qi];
          el.dispatchEvent(new Event("input"));
        }
      });
      notify("Suggested marks filled in from the model answers. Check them, then press Save marks.", "info");
    });
  });

  fresh("[data-ai-grade-quiz-all]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pending = state.quizAttemptsReview.filter(
        (a) => a.theoryPending
          && (!state.reviewClassFilter || a.classId === state.reviewClassFilter)
          && (!state.reviewQuizFilter || a.quizId === state.reviewQuizFilter)
      );
      if (!pending.length) return;
      if (!confirm(`Suggest and save marks for ${pending.length} unmarked attempt(s), by comparing each answer with the question's model answer? You can still open any attempt and change the marks afterwards.`)) return;
      btn.disabled = true;
      btn.textContent = "Marking...";
      let saved = 0;
      for (const attempt of pending) {
        const quiz = state.quizzes.find((q) => q.id === attempt.quizId);
        if (!quiz) continue;
        const marks = aiGradeTheoryQuestions(attempt, quiz);
        if (!Object.keys(marks).length) continue;
        const theoryScore = Object.values(marks).reduce((sum, v) => sum + Number(v || 0), 0);
        const mcqScore = savedMcqScore(quiz, attempt);
        const update = { theoryMarks: marks, theoryScore, finalScore: mcqScore + theoryScore, theoryPending: false, reviewedBy: state.me.uid, aiGraded: true };
        await updateDoc(doc(db, "quizAttempts", attempt.id), { ...update, reviewedAt: serverTimestamp() });
        Object.assign(attempt, update);
        saved += 1;
      }
      await redrawAttempts();
      notify(saved ? `Marks saved for ${saved} attempt(s). Open any attempt to change them.` : "No marks could be suggested: these questions have no model answer.", saved ? "ok" : "info");
    });
  });

  fresh("[data-save-attempt-review]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const attemptId = btn.dataset.saveAttemptReview;
      const attempt = state.quizAttemptsReview.find((a) => a.id === attemptId);
      if (!attempt) return;
      const quiz = state.quizzes.find((q) => q.id === attempt.quizId);
      if (!quiz) return;
      const theoryMarks = {};
      let theoryScore = 0;
      const inputs = qsa(`[data-review-attempt="${attemptId}"]`);
      for (const el of inputs) {
        const qi = Number(el.dataset.qi);
        const max = Number(el.dataset.max || 0);
        const raw = String(el.value || "").trim();
        // The card folds away after saving, so a forgotten box would not be noticed any more.
        if (!raw && String(attempt.answers?.[qi] ?? "").trim()) {
          notify(`Question ${qi + 1} has no marks yet. Enter the marks, or 0.`, "bad");
          el.focus();
          return;
        }
        const value = raw ? Number(raw) : 0;
        if (!Number.isFinite(value) || value < 0 || value > max) {
          notify(`Invalid marks for Q${qi + 1}. Use 0 to ${max}.`, "bad");
          el.focus();
          return;
        }
        theoryMarks[qi] = value;
        theoryScore += value;
      }
      const mcqScore = savedMcqScore(quiz, attempt);
      const update = { theoryMarks, theoryScore, finalScore: mcqScore + theoryScore, theoryPending: false, reviewedBy: state.me.uid };
      const saveButtons = qsa(`[data-save-attempt-review="${attemptId}"]`);
      saveButtons.forEach((b) => { b.disabled = true; });
      // The next student who still needs marks: first the ones below in the list, then from the top.
      const ids = qsa("[data-attempt-row]").map((el) => el.dataset.attemptRow);
      const at = ids.indexOf(attemptId);
      const nextId = btn.dataset.openNext
        ? [...ids.slice(at + 1), ...ids.slice(0, at)].find((id) => state.quizAttemptsReview.some((x) => x.id === id && x.quizId === quiz.id && x.theoryPending)) : "";
      try {
        await updateDoc(doc(db, "quizAttempts", attemptId), { ...update, reviewedAt: serverTimestamp() });
      } catch (err) {
        saveButtons.forEach((b) => { b.disabled = false; });
        return notify(err.message || "Could not save the marks.", "bad");
      }
      Object.assign(attempt, update);
      // The saved student folds to one line; the next one opens, or the list stays at this place.
      state.markDrafts.delete(attemptId);
      state.attemptOpen.delete(attemptId);
      if (nextId) state.attemptOpen.add(nextId);
      await redrawAttempts();
      qs(`[data-attempt-row="${nextId || attemptId}"]`)?.scrollIntoView({ block: nextId ? "start" : "center", behavior: "instant" });
      if (nextId) qs(`[data-attempt-row="${nextId}"] [data-view-attempt]`)?.focus({ preventScroll: true });
      const t = attemptTotals(quiz, attempt);
      const left = state.quizAttemptsReview.filter((x) => x.quizId === quiz.id && x.theoryPending).length;
      notify(`Marks saved for ${attempt.studentName || "the student"}: ${t.final} / ${t.total}. ${left ? `${left} left to mark.` : "Every student is marked."}`, "ok");
    });
  });

  fresh("[data-save-review]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.saveReview;
      const gradeInput = qs(`[data-grade="${id}"]`);
      const raw = String(gradeInput?.value ?? "").trim();
      const total = Number(gradeInput?.dataset.total) || 100;
      const grade = Number(raw);
      if (raw === "" || !Number.isFinite(grade) || grade < 0 || grade > total) {
        notify(`Enter a mark between 0 and ${total}.`);
        return;
      }
      const feedback = qs(`[data-feedback="${id}"]`)?.value || "";
      btn.disabled = true;
      try {
        await updateDoc(doc(db, "assignmentSubmissions", id), {
          grade,
          feedback,
          status: "reviewed",
          reviewedAt: serverTimestamp(),
        });
      } catch (err) {
        btn.disabled = false;
        notify(err.message || "Could not save the mark.");
        return;
      }
      const row = state.submissions.find((x) => x.id === id);
      if (row) Object.assign(row, { grade, feedback, status: "reviewed" });
      await renderAssignments(false);
      wireDynamicEvents();
      notify("Mark returned to the student.", "ok");
    });
  });

  fresh("[data-save-model-answer]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const assignmentId = btn.dataset.saveModelAnswer;
      const text = qs(`[data-model-answer="${assignmentId}"]`)?.value.trim() || "";
      btn.disabled = true;
      try {
        await setDoc(doc(db, "assignmentKeys", assignmentId), {
          teacherId: state.me.uid,
          assignmentId,
          modelAnswer: text,
          updatedAt: serverTimestamp(),
        });
        state.assignmentKeys[assignmentId] = { teacherId: state.me.uid, assignmentId, modelAnswer: text };
        btn.innerHTML = '<i class="bi bi-check2" aria-hidden="true"></i> Saved';
      } catch (err) {
        notify(err.message || "Could not save the model answer.");
      } finally {
        btn.disabled = false;
      }
    });
  });

  fresh("[data-ai-grade]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.aiGrade;
      const original = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Claude is marking...";
      try {
        const review = await requestAiGrade(id);
        state.aiReviews[id] = review;
      } catch (err) {
        notify(err.message);
        btn.disabled = false;
        btn.textContent = original;
        return;
      }
      await renderAssignments();
      wireDynamicEvents();
    });
  });

  fresh("[data-ai-grade-all]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const assignmentId = btn.dataset.aiGradeAll;
      const snap = await getDocs(query(
        collection(db, "assignmentSubmissions"),
        where("assignmentId", "==", assignmentId),
        where("teacherId", "==", state.me.uid)
      ));
      const pending = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((s) => s.fileId && s.status !== "reviewed" && !state.aiReviews[s.id]);
      if (!pending.length) return;
      if (!confirm(`Ask Claude to suggest marks for ${pending.length} submission(s)? This uses the Anthropic API and can take a minute per file. Students see nothing until you click Return.`)) return;
      btn.disabled = true;
      const failures = [];
      for (let i = 0; i < pending.length; i += 1) {
        btn.textContent = `Marking ${i + 1}/${pending.length}...`;
        try {
          state.aiReviews[pending[i].id] = await requestAiGrade(pending[i].id);
        } catch (err) {
          failures.push(`${pending[i].studentName || pending[i].id}: ${err.message}`);
        }
      }
      if (failures.length) notify(`Some submissions could not be AI-marked:\n\n${failures.join("\n")}`);
      await renderAssignments();
      wireDynamicEvents();
    });
  });

  fresh("[data-bulk-download-assignment]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const assignmentId = btn.dataset.bulkDownloadAssignment;
      const assignment = state.assignments.find((a) => a.id === assignmentId);
      if (!assignment) return notify("Assignment not found.");

      const submissionsSnap = await getDocs(query(
        collection(db, "assignmentSubmissions"),
        where("assignmentId", "==", assignmentId),
        where("teacherId", "==", state.me.uid)
      ));
      const submissions = submissionsSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((s) => s.fileUrl || s.fileId)
        .sort((a, b) => String(a.studentRollNo || "").localeCompare(String(b.studentRollNo || "")));

      if (!submissions.length) return notify("No submitted assignment files found.");

      const originalText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Preparing ZIP...";
      try {
        const usedNames = new Set();
        const files = [];
        for (let i = 0; i < submissions.length; i += 1) {
          const s = submissions[i];
          btn.textContent = `Downloading ${i + 1}/${submissions.length}...`;
          const roll = sanitizeFileName(s.studentRollNo || `student-${i + 1}`);
          const name = sanitizeFileName(s.studentName || "student");
          const originalFile = sanitizeFileName(s.fileName || "submission");
          let zipName = `${roll} - ${name} - ${originalFile}`;
          if (usedNames.has(zipName)) zipName = `${roll} - ${name} - ${i + 1} - ${originalFile}`;
          usedNames.add(zipName);
          files.push({
            name: zipName,
            bytes: await loadSubmissionFileBytes(s),
          });
        }

        btn.textContent = "Creating ZIP...";
        const zipBlob = makeZipBlob(files);
        const className = state.classes.find((c) => c.id === assignment.classId)?.name || assignment.classId;
        const filename = `${sanitizeFileName(className)} - A${assignment.assignmentNumber} - ${sanitizeFileName(assignment.title)} submissions.zip`;
        triggerBlobDownload(zipBlob, filename);
      } catch (err) {
        notify(err.message || "Bulk download failed.");
      } finally {
        btn.disabled = false;
        btn.textContent = originalText;
      }
    });
  });

  fresh("[data-del-assignment]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const assignmentId = btn.dataset.delAssignment;
      const assignment = state.assignments.find((a) => a.id === assignmentId);
      if (!assignment) return;
      if (!confirm(`Delete assignment "${assignment.title}" and all submissions?`)) return;

      const submissionsSnap = await getDocs(query(
        collection(db, "assignmentSubmissions"),
        where("assignmentId", "==", assignmentId),
        where("teacherId", "==", state.me.uid)
      ));

      for (const s of submissionsSnap.docs) {
        const data = s.data() || {};
        if (data.filePath) {
          await deleteObject(ref(storage, data.filePath)).catch(() => {});
        }
        if (data.fileId) {
          await deleteFirestorePayload(data.fileId).catch(() => {});
        }
        await deleteDoc(doc(db, "assignmentAiReviews", s.id)).catch(() => {});
        await deleteDoc(doc(db, "assignmentSubmissions", s.id));
      }

      await deleteDoc(doc(db, "assignmentKeys", assignmentId)).catch(() => {});
      await deleteDoc(doc(db, "assignments", assignmentId));
      await refreshData();
    });
  });

  fresh("[data-del-eval]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const evaluationId = btn.dataset.delEval;
      if (!evaluationId) return;
      if (!confirm("Delete this evaluation? Student will be able to submit again.")) return;
      await deleteEvaluationAsTeacher(evaluationId);
      await refreshData();
    });
  });
}

async function initAssignmentCreate() {
  qs("#assignmentForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const created = await addDoc(collection(db, "assignments"), {
      teacherId: state.me.uid,
      classId: qs("#assignmentClassId").value,
      assignmentNumber: Number(qs("#assignmentNumber").value),
      title: qs("#assignmentTitle").value.trim(),
      description: qs("#assignmentDescription")?.value.trim() || "",
      totalMarks: Math.max(1, Number(qs("#assignmentTotalMarks")?.value) || 20),
      deadline: new Date(qs("#assignmentDeadline").value).toISOString(),
      createdAt: serverTimestamp(),
    });
    const modelAnswer = qs("#assignmentModelAnswer")?.value.trim() || "";
    if (modelAnswer) {
      await setDoc(doc(db, "assignmentKeys", created.id), {
        teacherId: state.me.uid,
        assignmentId: created.id,
        modelAnswer,
        updatedAt: serverTimestamp(),
      });
    }
    state.assignmentClassFilter = qs("#assignmentClassId").value;
    state.assignmentNumberFilter = created.id;
    e.target.reset();
    qs("#assignmentCreatePanel")?.classList.add("hidden");
    qs("#toggleAssignmentCreate")?.setAttribute("aria-expanded", "false");
    await refreshData();
  });
}

async function boot() {
  state.me = await requireStaffRole(["teacher"]);
  qs("#whoami").textContent = `${state.me.name} (${state.me.email})`;
  const clockReady = syncServerClock(); // quiz times are shown by the server's clock
  wireStaticEvents();
  await initAssignmentCreate();
  await clockReady;
  await refreshData();
  startLiveSync();
}

// Real-time sync: student submissions, quiz attempts and content changed from
// another device (the mobile app, another browser) redraw this dashboard.
function startLiveSync() {
  setInterval(tickQuizClocks, 1000);
  const mine = (name) => query(collection(db, name), where("teacherId", "==", state.me.uid));
  const studentWork = new Set(["assignmentSubmissions", "quizAttempts", "assignmentAiReviews"]);
  watchLive({
    assignmentSubmissions: mine("assignmentSubmissions"),
    quizAttempts: mine("quizAttempts"),
    assignmentAiReviews: mine("assignmentAiReviews"),
    enrollments: mine("enrollments"),
    classes: mine("classes"),
    lectures: mine("lectures"),
    assignments: mine("assignments"),
    quizzes: mine("quizzes"),
    quizDrafts: mine("quizDrafts"),
    helpingMaterials: mine("helpingMaterials"),
  }, async (changed) => {
    if (changed.every((n) => studentWork.has(n))) {
      const jobs = [];
      if (changed.some((n) => n !== "quizAttempts")) jobs.push(renderAssignments());
      if (changed.includes("quizAttempts")) jobs.push(renderQuizAttemptReviews().then(() => renderQuizAnalytics(false)));
      await Promise.all(jobs);
      wireDynamicEvents();
    } else {
      await refreshData();
    }
  }, { paused: () => state.draftDirty });
}

boot().catch((err) => {
  notify(err.message);
});
