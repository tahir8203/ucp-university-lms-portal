import { requireStudentSession, logoutStudent, changeStudentPassword } from "./auth.js";
import { EVALUATION_SECTIONS, BADGE_RULES, POINTS } from "./constants.js";
import { qs, qsa, fmtDate, escapeHtml, formatFileSize, withLectureSequence } from "./utils.js";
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
  doc,
  query,
  where,
  limit,
  startAfter,
  writeBatch,
  increment,
  onSnapshot,
  ref,
  uploadBytes,
  getDownloadURL,
} from "./firebase.js";
import { uploadFileToFirestore, fileHref } from "./fileStore.js";
import { watchLive } from "./live.js";
import { attemptSummaryHtml, attemptTotals } from "./quiz-review.js";
import { carriesAnswers, LOCK_OLD_QUIZZES_FROM } from "./quiz-key.js";
import { notify, confirmDialog } from "./ui.js";
import { serverNow, syncServerClock, clockIsTrusted, quizDurationMs, quizEndMsFor, questionSeconds, questionTimesText, formatLeft, formatEnd } from "./quiz-time.js";
import { guardTypedOnly } from "./no-paste.js";

const state = {
  student: null,
  studentId: "",
  classes: [],
  enrollments: [],
  quizzes: [],
  quizAttempts: [],
  assignments: [],
  submissions: [],
  threads: [],
  lastThreadDoc: null,
  threadPage: 0,
  threadCursors: [],
  lectures: [],
  helping: [],
  helpingError: false,
  openResults: new Set(),
};

// One query for all of the student's classes instead of one query per class.
async function fetchForClasses(name) {
  const ids = state.classes.map((c) => c.id);
  if (!ids.length) return [];
  const groups = [];
  for (let i = 0; i < ids.length; i += 30) groups.push(ids.slice(i, i + 30));
  const snaps = await Promise.all(groups.map((part) => getDocs(query(collection(db, name), where("classId", "in", part)))));
  return snaps.flatMap((snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() })));
}

async function fetchMine(name) {
  const snap = await getDocs(query(collection(db, name), where("studentKey", "==", state.student.key)));
  const mine = new Set(state.classes.map((c) => c.id));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((row) => mine.has(row.classId));
}

let quizRuntime = null;
let antiCheatHandlers = null;

function promptToText(html) {
  const div = document.createElement("div");
  div.innerHTML = html || "";
  return div.textContent || div.innerText || "";
}

function normalizeMcqKey(raw) {
  if (raw === null || raw === undefined || raw === "") return null; // not answered (Number(null) is 0, which used to count as option A)
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (n >= 1 && n <= 4) return n;
  if (n >= 0 && n <= 3) return n + 1;
  return null;
}

function keyForDoc(raw) {
  return (raw || "").replace(/[^a-zA-Z0-9_-]/g, "_");
}

function classOptions(withAll = false) {
  const base = withAll ? ['<option value="">All classes</option>'] : ['<option value="">Select class</option>'];
  return base.concat(state.classes.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}${c.subject ? ` - ${escapeHtml(c.subject)}` : ""}</option>`)).join("");
}

function fillSelectors() {
  qs("#lectureClassFilter").innerHTML = classOptions(true);
  qs("#helpingClassFilter").innerHTML = classOptions(true);
  qs("#quizClassFilter").innerHTML = classOptions(true);
  qs("#assignmentClassFilter").innerHTML = classOptions(true);
  qs("#threadClassId").innerHTML = classOptions(false);
  qs("#certificateClassId").innerHTML = classOptions(false);
}

const COURSE_COLORS = ["#1d4ed8", "#0f766e", "#7c3aed", "#b45309", "#be185d", "#0369a1", "#4d7c0f", "#9333ea"];

function courseColor(id) {
  let h = 0;
  for (const ch of String(id || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COURSE_COLORS[h % COURSE_COLORS.length];
}

function toDate(value) {
  if (!value) return null;
  const d = typeof value === "string" ? new Date(value) : value?.toDate?.() ?? new Date(value);
  return Number.isNaN(d?.getTime?.()) ? null : d;
}

function classWork(classId) {
  const subIds = new Set(state.submissions.map((s) => s.assignmentId));
  const attempted = new Set(state.quizAttempts.map((a) => a.quizId));
  const assignments = state.assignments.filter((a) => a.classId === classId);
  const quizzes = state.quizzes.filter((q) => q.classId === classId && q.status === "published");
  const done = assignments.filter((a) => subIds.has(a.id)).length + quizzes.filter((q) => attempted.has(q.id)).length;
  const total = assignments.length + quizzes.length;
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0 };
}

function openSection(tabId, filterId, classId) {
  const filter = filterId ? qs(filterId) : null;
  if (filter && classId) {
    filter.value = classId;
    filter.dispatchEvent(new Event("change"));
  }
  qs(tabId)?.click();
}

function renderMyClasses() {
  const root = qs("#myClassesList");
  if (!root) return;
  if (!state.classes.length) {
    root.innerHTML = `<div class="empty-state"><i class="bi bi-journal-x" aria-hidden="true"></i>
      <h3>No classes yet</h3><p>Ask your teacher to enroll you in a class.</p></div>`;
    return;
  }
  const subIds = new Set(state.submissions.map((s) => s.assignmentId));
  const attempted = new Set(state.quizAttempts.map((a) => a.quizId));
  const pendingAssignments = state.assignments.filter((a) => !subIds.has(a.id));
  const openQuizzes = state.quizzes.filter((q) => q.status === "published" && !attempted.has(q.id));
  const now = Date.now();
  const upcoming = pendingAssignments
    .map((a) => ({ ...a, due: toDate(a.deadline) }))
    .filter((a) => !a.due || a.due.getTime() >= now - 86400000)
    .sort((a, b) => (a.due?.getTime() ?? Infinity) - (b.due?.getTime() ?? Infinity))
    .slice(0, 5);

  const stats = [
    { icon: "bi-collection", label: "Enrolled classes", value: state.classes.length },
    { icon: "bi-journal-arrow-up", label: "Assignments due", value: pendingAssignments.length },
    { icon: "bi-patch-question", label: "Quizzes to take", value: openQuizzes.length },
    { icon: "bi-trophy", label: "Points earned", value: state.points ?? "-" },
  ];

  const cards = state.classes.map((c) => {
    const work = classWork(c.id);
    const initials = String(c.name || "?").replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
    return `<article class="course-card">
      <div class="course-cover" style="--course:${courseColor(c.id)}"><span>${escapeHtml(initials || "C")}</span></div>
      <div class="course-body">
        <h3>${escapeHtml(c.name)}</h3>
        <p class="meta">${escapeHtml(c.subject || "No subject")} &middot; ${escapeHtml(c.semester || "-")}${c.teacherName ? ` &middot; ${escapeHtml(c.teacherName)}` : ""}</p>
        <div class="progress-row" aria-label="Course progress ${work.percent}%">
          <div class="progress-track"><div class="progress-fill" style="width:${work.percent}%"></div></div>
          <span>${work.total ? `${work.done}/${work.total} done` : "No work yet"}</span>
        </div>
        <div class="course-actions">
          <button type="button" class="btn-soft" data-open-lectures="${escapeHtml(c.id)}"><i class="bi bi-play-btn" aria-hidden="true"></i> Lectures</button>
          <button type="button" class="btn-soft" data-open-assignments="${escapeHtml(c.id)}"><i class="bi bi-journal-arrow-up" aria-hidden="true"></i> Assignments</button>
        </div>
      </div>
    </article>`;
  }).join("");

  const deadlines = upcoming.map((a) => {
    const className = state.classes.find((c) => c.id === a.classId)?.name || "";
    const days = a.due ? Math.ceil((a.due.getTime() - now) / 86400000) : null;
    const pill = days == null ? "" : days < 0 ? '<span class="pill pill-danger">Overdue</span>'
      : days <= 2 ? `<span class="pill pill-warn">${days === 0 ? "Today" : `${days}d left`}</span>`
      : `<span class="pill">${days}d left</span>`;
    return `<li><button type="button" data-open-assignments="${escapeHtml(a.classId)}">
      <span class="deadline-text"><strong>${escapeHtml(a.title || "Assignment")}</strong><span class="meta">${escapeHtml(className)} &middot; ${a.due ? fmtDate(a.due) : "No deadline"}</span></span>${pill}
    </button></li>`;
  }).join("");

  root.innerHTML = `
    <div class="stat-grid">${stats.map((s) => `<div class="stat-tile"><i class="bi ${s.icon}" aria-hidden="true"></i>
      <div><span class="stat-value">${escapeHtml(String(s.value))}</span><span class="stat-label">${s.label}</span></div></div>`).join("")}</div>
    <div class="dashboard-split">
      <section><h3 class="section-heading">My courses</h3><div class="course-grid">${cards}</div></section>
      <aside class="panel-card"><h3 class="section-heading">Upcoming deadlines</h3>
        ${deadlines ? `<ul class="deadline-list">${deadlines}</ul>` : '<p class="meta">Nothing due. You are all caught up.</p>'}
      </aside>
    </div>`;

  root.querySelectorAll("[data-open-lectures]").forEach((b) => b.addEventListener("click", () =>
    openSection("#student-lectures-tab", "#lectureClassFilter", b.dataset.openLectures)));
  root.querySelectorAll("[data-open-assignments]").forEach((b) => b.addEventListener("click", () =>
    openSection("#student-assignments-tab", "#assignmentClassFilter", b.dataset.openAssignments)));
}

async function loadLectures() {
  state.lectures = await fetchForClasses("lectures");
  renderLectures();
}

function renderLectures() {
  const classId = qs("#lectureClassFilter").value;
  const numberedRows = withLectureSequence(state.lectures.filter((l) => !classId || l.classId === classId));
  qs("#studentLecturesList").innerHTML = numberedRows
    .map((l) => {
      const className = state.classes.find((c) => c.id === l.classId)?.name || l.classId;
      const lectureNumber = Number(l.lectureNumber || l.displayLectureNumber || 1);
      const files = (l.files || []).map((f) => `<li>
        <a href="${escapeHtml(fileHref(f))}" target="_blank" rel="noopener"><i class="bi bi-file-earmark-arrow-down" aria-hidden="true"></i> ${escapeHtml(f.name)}</a>
        <span class="meta">${escapeHtml(formatFileSize(f.size))}</span>
      </li>`).join("");
      return `<article class="item">
        <h4>Lecture ${lectureNumber}: ${escapeHtml(l.title)}</h4>
        <p class="meta">${escapeHtml(className)} | ${escapeHtml(l.date)}</p>
        ${files ? `<ul class="lecture-file-list">${files}</ul>` : "<p class='meta'>No files</p>"}
        ${l.videoLink ? `<p><a href="${escapeHtml(l.videoLink)}" target="_blank" rel="noopener"><i class="bi bi-play-circle" aria-hidden="true"></i> Watch video</a></p>` : ""}
      </article>`;
    })
    .join("") || emptyState("bi-play-btn", "No lectures yet", "Lectures your teacher uploads will appear here.");
}

function emptyState(icon, title, text) {
  return `<div class="empty-state"><i class="bi ${icon}" aria-hidden="true"></i><h3>${escapeHtml(title)}</h3><p>${escapeHtml(text)}</p></div>`;
}

async function loadHelpingMaterials() {
  try {
    state.helping = await fetchForClasses("helpingMaterials");
    state.helpingError = false;
  } catch (error) {
    console.warn("Helping material list could not be loaded:", error);
    state.helping = [];
    state.helpingError = true;
  }
  renderHelpingMaterials();
}

function renderHelpingMaterials() {
  const container = qs("#studentHelpingList");
  if (!container) return;
  if (state.helpingError) {
    container.innerHTML = "<p>Helping material is not available right now.</p>";
    return;
  }
  const classId = qs("#helpingClassFilter").value;
  const rows = state.helping.filter((m) => !classId || m.classId === classId)
    .sort((a, b) => (b.updatedAt?.seconds || b.createdAt?.seconds || 0) - (a.updatedAt?.seconds || a.createdAt?.seconds || 0));
  container.innerHTML = rows
    .map((m) => {
      const className = state.classes.find((c) => c.id === m.classId)?.name || m.classId;
      const files = (m.files || []).map((f) => `<li>
        <a href="${escapeHtml(fileHref(f))}" target="_blank" rel="noopener"><i class="bi bi-file-earmark-arrow-down" aria-hidden="true"></i> ${escapeHtml(f.name)}</a>
        <span class="meta">${escapeHtml(formatFileSize(f.size))}</span>
      </li>`).join("");
      return `<article class="item">
        <h4>${escapeHtml(m.title || "Untitled material")}</h4>
        <p class="meta">${escapeHtml(className)}${m.category ? ` | ${escapeHtml(m.category)}` : ""} | ${fmtDate(m.updatedAt || m.createdAt)}</p>
        ${m.description ? `<p>${escapeHtml(m.description)}</p>` : ""}
        ${files ? `<ul class="lecture-file-list">${files}</ul>` : "<p class='meta'>No files</p>"}
        ${m.link ? `<p><a href="${escapeHtml(m.link)}" target="_blank" rel="noopener">Reference link</a></p>` : ""}
      </article>`;
    })
    .join("") || emptyState("bi-folder2-open", "No helping material yet", "Notes, books and slides shared by your teacher will appear here.");
}

const MARKS_COMING = "Your marks are being worked out. They will show here in a moment.";

// After a quiz the student sees the marks only: no questions, no options, and nothing that tells which answer was right.
function renderResultView(quiz, attempt) {
  if (!attempt) return "<p class='meta'>No attempt data found.</p>";
  const t = attemptTotals(quiz, attempt);
  if (!t.marked) return `<div class="result-card"><h4>Quiz submitted</h4><p class="meta">${MARKS_COMING}</p></div>`;
  return `<div class="result-card">
    <h4>Your result: ${t.final} / ${t.total} ${attempt.theoryPending ? "<span class='status-badge tone-amber'>Short questions to be marked</span>" : ""}</h4>
    ${attemptSummaryHtml(quiz, attempt)}
    <p class="meta result-note"><i class="bi bi-eye-slash" aria-hidden="true"></i> Questions and answers are not shown after a quiz. For any question about your marks, ask your teacher.</p>
  </div>`;
}

function latestAttempt(quizId) {
  return state.quizAttempts
    .filter((a) => a.quizId === quizId)
    .sort((a, b) => (b.submittedAt?.seconds || 0) - (a.submittedAt?.seconds || 0))[0];
}

function renderQuizzesList() {
  const classId = qs("#quizClassFilter").value;
  const rows = state.quizzes.filter((q) => (!classId || q.classId === classId) && q.status === "published")
    .sort((a, b) => String(a.classId).localeCompare(String(b.classId)) || Number(a.quizNumber || 0) - Number(b.quizNumber || 0));
  qs("#studentQuizzesList").innerHTML = rows.map((q) => {
    const attempts = state.quizAttempts.filter((a) => a.quizId === q.id);
    const attempt = latestAttempt(q.id);
    const attemptsUsed = attempts.filter((a) => !a.unlockedAt).length;
    const limitCount = Number(q.attemptLimit || 1);
    const isLockedByTeacher = attempt?.locked === true;
    // The timer of a quiz runs for the whole class from the moment it was published.
    const endMs = quizEndMsFor(q, attempts);
    const timeOver = !!endMs && serverNow() >= endMs;
    const canAttempt = q.acceptingAttempts && !timeOver && attemptsUsed < limitCount && !isLockedByTeacher;
    const className = state.classes.find((c) => c.id === q.classId)?.name || q.classId;
    const total = (q.questions || []).reduce((sum, x) => sum + Number(x.type === "theory" ? (x.maxMarks || 5) : 1), 0);
    const badge = canAttempt ? "<span class='status-badge tone-green'>Open</span>"
      : isLockedByTeacher ? "<span class='status-badge tone-red'>Locked</span>"
      : attempt ? "<span class='status-badge tone-blue'>Done</span>"
      : q.acceptingAttempts && timeOver ? "<span class='status-badge tone-slate'>Time over</span>"
      : "<span class='status-badge tone-slate'>Closed</span>";
    const blocked = isLockedByTeacher ? "Locked. Ask your teacher to unlock it."
      : attemptsUsed >= limitCount ? "You have used all attempts."
      : !q.acceptingAttempts ? "Your teacher has not opened this quiz."
      : `The time for this quiz is over. It ended at ${formatEnd(endMs)}.`;
    const score = attempt ? attemptTotals(q, attempt) : null;
    return `<article class="item quiz-card">
      <div class="quiz-card-head">
        <div>
          <h4>${escapeHtml(q.title)} ${badge}</h4>
          <p class="meta">Quiz ${escapeHtml(String(q.quizNumber ?? ""))} · ${escapeHtml(className)}</p>
        </div>
        ${score?.marked ? `<div class="quiz-card-score"><strong>${score.final}/${score.total}</strong><span>${attempt.theoryPending ? "so far" : `${score.percent}%`}</span></div>`
          : score ? `<div class="quiz-card-score"><strong>…/${score.total}</strong><span>marking</span></div>` : ""}
      </div>
      <ul class="quiz-facts">
        <li><i class="bi bi-list-check" aria-hidden="true"></i> ${(q.questions || []).length} questions · ${total} marks</li>
        <li><i class="bi bi-stopwatch" aria-hidden="true"></i> ${Number(q.durationMin || 0)} minutes</li>
        ${questionTimesText(q) ? `<li><i class="bi bi-hourglass-split" aria-hidden="true"></i> ${escapeHtml(questionTimesText(q).replace(/^e/, "E"))}</li>` : ""}
        <li><i class="bi bi-arrow-repeat" aria-hidden="true"></i> Attempts ${attemptsUsed}/${limitCount}</li>
        <li><i class="bi bi-shield-check" aria-hidden="true"></i> Anti-cheat ${q.antiCheatEnabled !== false ? "on" : "off"}</li>
      </ul>
      ${canAttempt && endMs ? `<p class="quiz-left"><i class="bi bi-stopwatch" aria-hidden="true"></i><span>The timer is running: <strong data-quiz-ends="${endMs}">${formatLeft((endMs - serverNow()) / 1000)}</strong> left. This quiz closes at ${formatEnd(endMs)}, whether or not you have started.</span></p>` : ""}
      <div class="inline-actions">
        ${canAttempt ? `<button data-start-quiz="${q.id}" type="button" class="btn-primary-solid"><i class="bi bi-play-fill" aria-hidden="true"></i> Start quiz</button>` : `<span class="meta">${blocked}</span>`}
        ${attempt ? (state.openResults.has(q.id)
          ? `<button data-view-result="${q.id}" type="button"><i class="bi bi-chevron-up" aria-hidden="true"></i> Hide my result</button>`
          : `<button data-view-result="${q.id}" type="button"><i class="bi bi-clipboard-data" aria-hidden="true"></i> View my result</button>`) : ""}
      </div>
      <div id="result_${q.id}">${attempt && state.openResults.has(q.id) ? renderResultView(q, attempt) : ""}</div>
    </article>`;
  }).join("") || emptyState("bi-patch-question", "No quizzes yet", "Quizzes your teacher publishes will appear here.");

  qsa("[data-start-quiz]").forEach((btn) => btn.addEventListener("click", async () => {
    btn.disabled = true;
    if (!clockIsTrusted()) await syncServerClock({ force: true }); // the end time must not depend on this phone's clock
    btn.disabled = false;
    startQuiz(btn.dataset.startQuiz);
  }));
  qsa("[data-view-result]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const quiz = state.quizzes.find((q) => q.id === btn.dataset.viewResult);
      const box = qs(`#result_${quiz.id}`);
      const open = !state.openResults.has(quiz.id);
      if (open) state.openResults.add(quiz.id); else state.openResults.delete(quiz.id);
      box.innerHTML = open ? renderResultView(quiz, latestAttempt(quiz.id)) : "";
      btn.innerHTML = open ? '<i class="bi bi-chevron-up" aria-hidden="true"></i> Hide my result' : '<i class="bi bi-clipboard-data" aria-hidden="true"></i> View my result';
    });
  });
}

let pasteNoticeAt = 0; // the "no pasting" notice is not stacked when someone keeps trying

// Counts down the time left in the list, and closes a quiz there when its time ends.
function tickQuizList() {
  let ended = false;
  qsa("[data-quiz-ends]").forEach((el) => {
    const left = (Number(el.dataset.quizEnds) - serverNow()) / 1000;
    if (left <= 0) ended = true;
    el.textContent = formatLeft(left);
    el.closest(".quiz-left")?.classList.toggle("is-low", left <= 60);
  });
  // While a quiz is open the list is not redrawn, so nothing moves under the student's finger.
  if (ended && (!quizRuntime || quizRuntime.endReason)) renderQuizzesList();
}

// The quiz in progress is saved on this device after every answer, so a reload, a crash or a
// dropped connection does not lose it. The end time is the same for the whole class, so time
// keeps running while the page is closed.
const QUIZ_SAVE_PREFIX = "lms_quiz_";
function quizSaveKey(quizId) {
  return `${QUIZ_SAVE_PREFIX}${keyForDoc(state.student.key)}_${quizId}`;
}

function persistQuizRuntime() {
  if (!quizRuntime) return;
  try {
    localStorage.setItem(quizSaveKey(quizRuntime.quiz.id), JSON.stringify({
      quizId: quizRuntime.quiz.id,
      idx: quizRuntime.idx,
      answers: quizRuntime.answers,
      lockedMcq: quizRuntime.lockedMcq,
      attemptNo: quizRuntime.attemptNo,
      attemptSeq: quizRuntime.attemptSeq,
      questionEndMs: quizRuntime.questionEndMs,
      questionClosed: quizRuntime.questionClosed,
      sharedTimer: quizRuntime.sharedTimer,
      endReason: quizRuntime.endReason,
      violations: quizRuntime.violations,
      violationLog: quizRuntime.violationLog,
      antiCheat: quizRuntime.antiCheat,
      antiCheatLimit: quizRuntime.antiCheatLimit,
      stopped: quizRuntime.stopped,
      stoppedAtMs: quizRuntime.stoppedAtMs,
      awaySinceMs: quizRuntime.awaySinceMs,
      awayMs: quizRuntime.awayMs,
      startedAtMs: quizRuntime.startedAtMs,
      endAtMs: quizRuntime.endAtMs,
    }));
  } catch {
    // storage full or blocked: the quiz still works, it just cannot be restored after a reload
  }
}

function clearSavedQuiz(quizId) {
  try { localStorage.removeItem(quizSaveKey(quizId)); } catch { /* ignore */ }
}

function clearQuizRuntime() {
  if (quizRuntime?.timer) clearInterval(quizRuntime.timer);
  quizRuntime?.unwatch?.();
  if (quizRuntime?.tickHandler) {
    document.removeEventListener("visibilitychange", quizRuntime.tickHandler);
    window.removeEventListener("focus", quizRuntime.tickHandler);
  }
  detachAntiCheat();
  quizRuntime = null;
  window.__lmsBusy = false;
  document.body.classList.remove("quiz-in-progress");
}

// ---- Time of one question. It starts when the question is opened for the first time and keeps
// running, also when the student looks at another question, leaves the page or reloads it.
function questionSecondsLeft(i) {
  const limit = questionSeconds(quizRuntime.quiz.questions[i], quizRuntime.quiz);
  if (!limit) return Infinity;
  const end = quizRuntime.questionEndMs[i];
  return end ? Math.max(0, (end - serverNow()) / 1000) : limit;
}

// Up to two minutes are shown in seconds, a longer time as 4:59.
const questionClock = (left, limit) => (limit > 120 ? formatLeft(left) : String(Math.ceil(left)));

const isAnswered = (answer) => answer !== null && String(answer).trim() !== "";

/** The next question that still needs an answer and has time left, or -1. */
function nextOpenQuestion(from) {
  const { quiz, answers, lockedMcq, questionClosed } = quizRuntime;
  const count = quiz.questions.length;
  for (let step = 1; step < count; step += 1) {
    const i = (from + step) % count;
    if (!lockedMcq[i] && !questionClosed[i] && !isAnswered(answers[i]) && questionSecondsLeft(i) > 0) return i;
  }
  return -1;
}

// "Next" is below the options: on a small phone the new question would open half-way down, with its
// first lines above the screen. Go up to where the question starts, only when it is out of sight.
function showQuestionStart() {
  const start = qs(".quiz-attempt-qno");
  const barEnd = document.querySelector(".topbar")?.getBoundingClientRect().bottom || 0;
  if (start && start.getBoundingClientRect().top < barEnd + 10) start.scrollIntoView({ block: "start", behavior: "instant" });
}

// The time of the question on the screen has ended: close it and go on with the quiz.
function closeQuestionForTime(i) {
  quizRuntime.questionClosed[i] = true;
  const next = nextOpenQuestion(i);
  const canStillWrite = quizRuntime.quiz.questions.some((q, n) => q.type === "theory" && !quizRuntime.questionClosed[n]);
  if (next < 0 && !canStillWrite) {
    endQuiz("question_timer"); // nothing is left to answer
    return;
  }
  if (next >= 0) quizRuntime.idx = next;
  // Said inside the quiz, not in a pop-up: a pop-up could cover the Next button while the seconds run.
  quizRuntime.note = next >= 0 ? `Time is over for question ${i + 1}. You are now on question ${next + 1}.` : "";
  persistQuizRuntime();
  renderQuizAttemptArea();
  if (next >= 0) showQuestionStart();
}

// The quiz is over (time finished): nothing can be answered any more and the answers are sent
// until they arrive.
async function endQuiz(reason) {
  const runtime = quizRuntime;
  if (!runtime || runtime.endReason || runtime.checkingClock) return;
  if (reason !== "question_timer" && !clockIsTrusted()) {
    // The device slept or its clock was changed: ask the server before closing the quiz.
    runtime.checkingClock = true;
    await syncServerClock({ force: true });
    runtime.checkingClock = false;
    if (quizRuntime !== runtime || runtime.submitting || serverNow() < runtime.endAtMs) return;
  }
  runtime.endReason = reason;
  persistQuizRuntime();
  renderQuizAttemptArea();
  submitQuiz({ skipConfirm: true, reason });
}

function paintQuizTimers() {
  const totalEl = qs("#quizTimeLeft");
  if (totalEl) {
    totalEl.textContent = formatLeft(quizRuntime.secondsLeft);
    totalEl.closest(".quiz-timer")?.classList.toggle("is-low", quizRuntime.secondsLeft <= 60);
  }
  const box = qs("#questionTimer");
  if (!box) return;
  const limit = questionSeconds(quizRuntime.quiz.questions[quizRuntime.idx], quizRuntime.quiz);
  const left = questionSecondsLeft(quizRuntime.idx);
  qs("#questionTimeLeft").textContent = questionClock(left, limit);
  box.classList.toggle("is-low", left <= 10 && !quizRuntime.lockedMcq[quizRuntime.idx]);
  box.querySelector(".q-timer-fill").style.width = `${Math.min(100, (left / limit) * 100)}%`;
}

// The teacher can give more time (or start the quiz again) while students are inside it.
function watchRunningQuiz() {
  const runtime = quizRuntime;
  runtime.unwatch = onSnapshot(doc(db, "quizzes", runtime.quiz.id), (snap) => {
    if (quizRuntime !== runtime || !runtime.sharedTimer || runtime.stopped || runtime.endReason || !snap.exists()) return;
    const now = snap.data();
    if (now.status !== "published" || !now.startedAt) return;
    const endMs = quizEndMsFor(now, state.quizAttempts.filter((a) => a.quizId === runtime.quiz.id));
    const listed = state.quizzes.find((q) => q.id === runtime.quiz.id);
    if (listed) Object.assign(listed, { startedAt: now.startedAt, durationMin: now.durationMin });
    if (!endMs || Math.abs(endMs - runtime.endAtMs) < 1000) return;
    qsa(`[data-quiz-ends="${runtime.endAtMs}"]`).forEach((el) => { el.dataset.quizEnds = String(endMs); });
    runtime.endAtMs = endMs;
    runtime.secondsLeft = Math.max(0, (endMs - serverNow()) / 1000);
    persistQuizRuntime();
    const endsAt = qs("#quizEndsAt");
    if (endsAt) endsAt.textContent = formatEnd(endMs);
    paintQuizTimers();
    notify(`Your teacher changed the quiz time. It now ends at ${formatEnd(endMs)}.`, "info");
  }, () => {}); // no connection: the end time already known stays
}

function getAntiCheatLimit(quiz) {
  const n = Number(quiz?.antiCheatLimit);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}

// Anti-cheat. The setting and the limit are fixed when the attempt starts (quizRuntime.antiCheat,
// quizRuntime.antiCheatLimit) and are saved with the answers, so a reload or a change made by
// the teacher in the middle of the quiz cannot switch it off for an attempt that is running.
function antiCheatWarningText() {
  const limit = quizRuntime.antiCheatLimit;
  const n = Number(quizRuntime.violations || 0);
  const left = limit - n;
  return `Warning ${n} of ${limit}. ${left === 1 ? "One more and the quiz stops." : `The quiz stops at warning ${limit}.`}`;
}

// One absence is one warning, however many events the browser sends for it. The time away is
// written into the warning when the student comes back.
function noteQuizReturn() {
  if (!quizRuntime || !quizRuntime.awaySinceMs) return;
  if (document.visibilityState !== "visible") return;
  const awayMs = Math.max(0, Date.now() - quizRuntime.awaySinceMs);
  quizRuntime.awaySinceMs = 0;
  quizRuntime.lastReturnMs = Date.now();
  quizRuntime.awayMs = Number(quizRuntime.awayMs || 0) + awayMs;
  const log = quizRuntime.violationLog || [];
  const last = log[log.length - 1];
  if (last && last.leave) last.a = Math.round(awayMs / 1000);
  persistQuizRuntime();
}

function stopQuizForAntiCheat() {
  if (!quizRuntime) return;
  if (!quizRuntime.stopped) {
    quizRuntime.stopped = true;
    quizRuntime.stoppedAtMs = serverNow();
  }
  persistQuizRuntime();
  renderQuizAttemptArea();
  submitQuiz({ skipConfirm: true, reason: "anti_cheat" });
}

function attachAntiCheat() {
  if (!quizRuntime?.antiCheat) return;
  const limit = quizRuntime.antiCheatLimit;
  const reportViolation = (reason, leave = false) => {
    if (!quizRuntime || quizRuntime.submitting || quizRuntime.stopped || quizRuntime.endReason) return;
    const now = Date.now();
    if (leave) {
      if (quizRuntime.awaySinceMs) return;                          // still the same absence
      if (now - Number(quizRuntime.lastReturnMs || 0) < 1000) return; // late event from the absence that just ended
      quizRuntime.awaySinceMs = now;
    }
    quizRuntime.violations = Number(quizRuntime.violations || 0) + 1;
    const entry = { r: reason, t: Math.max(0, Math.round((serverNow() - quizRuntime.startedAtMs) / 1000)) };
    if (leave) entry.leave = true;
    quizRuntime.violationLog = [...(quizRuntime.violationLog || []), entry].slice(-25);
    persistQuizRuntime();
    if (quizRuntime.violations >= limit) {
      stopQuizForAntiCheat();
      return;
    }
    const text = `${reason} ${antiCheatWarningText()}`;
    const msg = qs("#quizAntiCheatMsg");
    if (msg) { msg.className = "bad"; msg.textContent = text; }
    notify(text, "bad");
  };
  antiCheatHandlers = {
    visibility: () => {
      if (document.visibilityState !== "visible") reportViolation("You left the quiz screen.", true);
      else noteQuizReturn();
    },
    blur: () => reportViolation("You left the quiz screen.", true),
    back: () => noteQuizReturn(),
    copy: (e) => {
      e.preventDefault();
      reportViolation("Copying is not allowed during the quiz.");
    },
    paste: (e) => {
      e.preventDefault();
      reportViolation("Pasting is not allowed during the quiz.");
    },
    contextmenu: (e) => {
      e.preventDefault();
    },
  };
  document.addEventListener("visibilitychange", antiCheatHandlers.visibility);
  window.addEventListener("blur", antiCheatHandlers.blur);
  window.addEventListener("focus", antiCheatHandlers.back);
  // Some phones do not send "focus" when the student comes back: touching the quiz means they are back.
  document.addEventListener("pointerdown", antiCheatHandlers.back, true);
  document.addEventListener("keydown", antiCheatHandlers.back, true);
  document.addEventListener("copy", antiCheatHandlers.copy);
  document.addEventListener("paste", antiCheatHandlers.paste);
  document.addEventListener("contextmenu", antiCheatHandlers.contextmenu);
  // The page was closed or reloaded while the student was away: that absence ends now.
  noteQuizReturn();
}

function detachAntiCheat() {
  if (!antiCheatHandlers) return;
  document.removeEventListener("visibilitychange", antiCheatHandlers.visibility);
  window.removeEventListener("blur", antiCheatHandlers.blur);
  window.removeEventListener("focus", antiCheatHandlers.back);
  document.removeEventListener("pointerdown", antiCheatHandlers.back, true);
  document.removeEventListener("keydown", antiCheatHandlers.back, true);
  document.removeEventListener("copy", antiCheatHandlers.copy);
  document.removeEventListener("paste", antiCheatHandlers.paste);
  document.removeEventListener("contextmenu", antiCheatHandlers.contextmenu);
  antiCheatHandlers = null;
}

function startQuiz(quizId, saved = null) {
  const quiz = state.quizzes.find((q) => q.id === quizId);
  if (!quiz) return;
  if (quizRuntime) return notify("Finish the quiz you already started first.", "info");
  const quizAttempts = state.quizAttempts.filter((a) => a.quizId === quiz.id);
  const attempts = quizAttempts.filter((a) => !a.unlockedAt).length;
  const now = serverNow();
  const classEndMs = quizEndMsFor(quiz, quizAttempts);
  if (!saved) {
    if (!quiz.acceptingAttempts) return notify("Your teacher has not opened this quiz yet.", "info");
    if (attempts >= Number(quiz.attemptLimit || 1)) return notify("You have used all attempts for this quiz.", "info");
    if (!(quiz.questions || []).length) return notify("This quiz has no questions yet.", "info");
    if (classEndMs && now >= classEndMs) {
      renderQuizzesList();
      return notify("The time for this quiz is over.", "info");
    }
  }
  const count = quiz.questions.length;
  // A quiz that was started before the shared timer existed keeps the end time it was given.
  const sharedTimer = saved ? !!saved.sharedTimer : !!classEndMs;
  const endAtMs = !saved ? (classEndMs || now + quizDurationMs(quiz))
    : sharedTimer && classEndMs && now < saved.endAtMs ? classEndMs : saved.endAtMs;
  const fit = (arr, fill) => Array.from({ length: count }, (_, i) => (Array.isArray(arr) && arr[i] !== undefined ? arr[i] : fill(i)));
  quizRuntime = {
    quiz,
    idx: Math.min(Math.max(0, Number(saved?.idx || 0)), count - 1),
    answers: fit(saved?.answers, () => null),
    lockedMcq: fit(saved?.lockedMcq, () => false),
    attemptNo: saved?.attemptNo || attempts + 1,
    attemptSeq: saved?.attemptSeq || quizAttempts.length + 1,
    questionEndMs: fit(saved?.questionEndMs, () => 0),
    questionClosed: fit(saved?.questionClosed, () => false),
    violations: Number(saved?.violations || 0),
    violationLog: Array.isArray(saved?.violationLog) ? saved.violationLog : [],
    // Anti-cheat that was on when the attempt started stays on until it is submitted.
    antiCheat: !!saved?.antiCheat || quiz.antiCheatEnabled !== false,
    antiCheatLimit: saved?.antiCheat && Number(saved.antiCheatLimit) >= 1 ? Math.floor(Number(saved.antiCheatLimit)) : getAntiCheatLimit(quiz),
    stopped: !!saved?.stopped,
    stoppedAtMs: Number(saved?.stoppedAtMs || 0),
    awaySinceMs: Number(saved?.awaySinceMs || 0),
    awayMs: Number(saved?.awayMs || 0),
    lastReturnMs: 0,
    startedAtMs: saved?.startedAtMs || now,
    sharedTimer,
    endAtMs,
    secondsLeft: Math.max(0, (endAtMs - now) / 1000),
    endReason: "",
    checkingClock: false,
    note: "",
    autoRetryAtMs: 0,
    timer: null,
    tickHandler: null,
    unwatch: null,
  };
  window.__lmsBusy = true;
  document.body.classList.add("quiz-in-progress");
  persistQuizRuntime();
  renderQuizAttemptArea();
  attachAntiCheat();
  qs("#quizAttemptArea")?.scrollIntoView({ block: "start", behavior: "instant" });
  // Browsers slow down or pause timers in background tabs (especially on phones), so the time
  // left is always worked out from the fixed end time instead of counting the ticks.
  const tick = () => {
    if (!quizRuntime || quizRuntime.submitting) return;
    const time = serverNow();
    quizRuntime.secondsLeft = Math.max(0, (quizRuntime.endAtMs - time) / 1000);
    if (quizRuntime.stopped || quizRuntime.endReason) {
      // The quiz has ended. If sending failed (no internet), try again every few seconds.
      if (time >= quizRuntime.autoRetryAtMs) submitQuiz({ skipConfirm: true, reason: quizRuntime.stopped ? "anti_cheat" : quizRuntime.endReason });
      return;
    }
    if (quizRuntime.secondsLeft <= 0) {
      endQuiz("timer");
      return;
    }
    paintQuizTimers();
    // While the page is hidden the next question is not opened, so its minute does not start unseen.
    const i = quizRuntime.idx;
    if (!document.hidden && !quizRuntime.lockedMcq[i] && !quizRuntime.questionClosed[i] && questionSecondsLeft(i) <= 0) closeQuestionForTime(i);
  };
  quizRuntime.tickHandler = tick;
  quizRuntime.timer = setInterval(tick, 250);
  document.addEventListener("visibilitychange", tick);
  window.addEventListener("focus", tick);
  watchRunningQuiz();
}

// After a reload or a crash: pick the saved quiz up again, or submit it if its time ran out meanwhile.
function resumeSavedQuiz() {
  if (quizRuntime) return;
  let keys = [];
  try { keys = Object.keys(localStorage).filter((k) => k.startsWith(`${QUIZ_SAVE_PREFIX}${keyForDoc(state.student.key)}_`)); } catch { return; }
  for (const key of keys) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(key)); } catch { /* ignore */ }
    const quiz = saved && state.quizzes.find((q) => q.id === saved.quizId);
    const alreadySubmitted = saved && state.quizAttempts.filter((a) => a.quizId === saved.quizId).length >= Number(saved.attemptSeq || 1);
    if (!quiz || !Array.isArray(saved.answers) || alreadySubmitted) {
      try { localStorage.removeItem(key); } catch { /* ignore */ }
      continue;
    }
    qs("#student-quizzes-tab")?.click();
    startQuiz(saved.quizId, saved);
    if (quizRuntime.stopped || (quizRuntime.antiCheat && quizRuntime.violations >= quizRuntime.antiCheatLimit)) {
      // The quiz had already reached the last warning: reloading the page does not open it again.
      notify("This quiz was stopped by anti-cheat. Your saved answers are being submitted.", "info");
      stopQuizForAntiCheat();
    } else if (saved.endReason || serverNow() >= quizRuntime.endAtMs) {
      notify("The time for your quiz ran out while you were away. Your saved answers are being submitted.", "info");
      endQuiz(saved.endReason || "resume_expired");
    } else {
      notify("Your quiz was restored with your saved answers. The timer kept running while you were away.", "info");
    }
    return;
  }
}

function renderQuizAttemptArea() {
  if (!quizRuntime) {
    qs("#quizAttemptArea").innerHTML = "";
    return;
  }
  if (quizRuntime.stopped) {
    const limit = quizRuntime.antiCheatLimit;
    qs("#quizAttemptArea").innerHTML = `<article class="item quiz-attempt-card quiz-stopped">
      <div class="quiz-stopped-head"><i class="bi bi-shield-x" aria-hidden="true"></i><div>
        <h4>Quiz stopped</h4>
        <p>${escapeHtml(quizRuntime.quiz.title)}</p>
      </div></div>
      <p>You reached ${limit} anti-cheat warning${limit === 1 ? "" : "s"}, so this quiz was stopped. No more questions can be answered. The answers you had given are sent to your teacher.</p>
      <p id="quizAntiCheatMsg" class="meta" role="status">Sending your answers...</p>
      <div class="quiz-attempt-actions"><button id="quizResendBtn" type="button" class="quiz-submit-btn" hidden><i class="bi bi-arrow-repeat" aria-hidden="true"></i> Send now</button></div>
    </article>`;
    qs("#quizResendBtn")?.addEventListener("click", () => submitQuiz({ skipConfirm: true, reason: "anti_cheat" }));
    return;
  }
  if (quizRuntime.endReason) {
    const allClosed = quizRuntime.endReason === "question_timer";
    qs("#quizAttemptArea").innerHTML = `<article class="item quiz-attempt-card quiz-stopped quiz-time-up">
      <div class="quiz-stopped-head"><i class="bi bi-alarm" aria-hidden="true"></i><div>
        <h4>Time is over</h4>
        <p>${escapeHtml(quizRuntime.quiz.title)}</p>
      </div></div>
      <p>${allClosed ? "The time of the last question has ended and every question is closed." : "The quiz time has ended."} No more questions can be answered. The answers you had given are sent to your teacher.</p>
      <p id="quizAntiCheatMsg" class="meta" role="status">Sending your answers...</p>
      <div class="quiz-attempt-actions"><button id="quizResendBtn" type="button" class="quiz-submit-btn" hidden><i class="bi bi-arrow-repeat" aria-hidden="true"></i> Send now</button></div>
    </article>`;
    qs("#quizResendBtn")?.addEventListener("click", () => submitQuiz({ skipConfirm: true, reason: quizRuntime.endReason }));
    return;
  }
  const at = quizRuntime.idx;
  const q = quizRuntime.quiz.questions[at];
  const limitSeconds = questionSeconds(q, quizRuntime.quiz);
  const locked = !!quizRuntime.lockedMcq[at];
  if (limitSeconds && !locked && !quizRuntime.questionEndMs[at]) {
    quizRuntime.questionEndMs[at] = serverNow() + limitSeconds * 1000; // opened for the first time: its time starts now
    persistQuizRuntime();
  }
  if (!locked && questionSecondsLeft(at) <= 0) quizRuntime.questionClosed[at] = true;
  const closed = !locked && quizRuntime.questionClosed[at];
  // The timer stays on the screen after the answer is given too, so a student always sees it.
  const questionTimer = limitSeconds && !closed && (!locked || quizRuntime.questionEndMs[at]) ? `<div class="q-timer${locked ? " is-answered" : ""}" id="questionTimer" role="timer" aria-label="Time left for this question">
      <p><i class="bi bi-hourglass-split" aria-hidden="true"></i> <strong id="questionTimeLeft">${questionClock(questionSecondsLeft(at), limitSeconds)}</strong> <span>${limitSeconds > 120 ? "" : "seconds "}left<span class="q-timer-more"> for this question</span></span></p>
      <div class="q-timer-track"><div class="q-timer-fill"></div></div>
    </div>` : "";
  const prompt = q.promptHtml || q.text || "";
  const options = q.type === "theory"
    ? `<textarea id="theoryAnswer" rows="6" class="quiz-theory-input" autocomplete="off" placeholder="Type your answer here. Pasting is turned off." ${closed ? "readonly" : ""}>${escapeHtml(String(quizRuntime.answers[at] || ""))}</textarea>
      <p id="pasteMsg" class="bad" role="status"></p>`
    : q.options.map((opt, i) => {
      const key = i + 1;
      const isChecked = quizRuntime.answers[at] === key;
      const disabled = locked || closed ? "disabled" : "";
      const letter = String.fromCharCode(64 + key);
      return `<label class="quiz-option${isChecked ? " selected" : ""}${disabled ? " is-disabled" : ""}">
        <input type="radio" name="qopt" value="${key}" ${isChecked ? "checked" : ""} ${disabled}/>
        <span class="quiz-option-badge">${letter}</span>
        <span class="quiz-option-text">${escapeHtml(opt)}</span>
      </label>`;
    }).join("");
  const total = quizRuntime.quiz.questions.length;
  const isFirst = quizRuntime.idx === 0;
  const isLast = quizRuntime.idx === total - 1;
  const answeredCount = quizRuntime.answers.filter(isAnswered).length;
  const progressPct = Math.round((answeredCount / total) * 100);
  const limit = quizRuntime.antiCheatLimit;
  const warned = Number(quizRuntime.violations || 0);
  const dots = quizRuntime.quiz.questions.map((_, i) => {
    const done = isAnswered(quizRuntime.answers[i]);
    const over = !done && (quizRuntime.questionClosed[i] || questionSecondsLeft(i) <= 0);
    return `<button type="button" class="quiz-dot${i === at ? " is-current" : ""}${done ? " is-answered" : ""}${over ? " is-over" : ""}" data-goto-q="${i}" aria-label="Question ${i + 1}${done ? ", answered" : over ? ", time over" : ""}">${i + 1}</button>`;
  }).join("");
  qs("#quizAttemptArea").innerHTML = `<article class="item quiz-attempt-card">
    <div class="quiz-attempt-head">
      <h4>${escapeHtml(quizRuntime.quiz.title)}</h4>
      <div class="quiz-attempt-timers">
        <span class="quiz-timer${quizRuntime.secondsLeft <= 60 ? " is-low" : ""}" title="Time left for the whole quiz"><i class="bi bi-stopwatch" aria-hidden="true"></i> <span class="visually-hidden">Time left for the whole quiz</span> <span id="quizTimeLeft">${formatLeft(quizRuntime.secondsLeft)}</span></span>
      </div>
    </div>
    <p class="quiz-ends-at meta">Quiz ends at <span id="quizEndsAt">${formatEnd(quizRuntime.endAtMs)}</span></p>
    <div class="quiz-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${answeredCount}"><div class="quiz-progress-fill" style="width:${progressPct}%"></div></div>
    <p class="quiz-attempt-qno"><strong>Question ${quizRuntime.idx + 1} of ${total}</strong> <span class="meta">· ${answeredCount} answered</span></p>
    <p id="quizAntiCheatMsg" class="bad" role="alert">${quizRuntime.antiCheat && warned ? antiCheatWarningText() : ""}</p>
    ${quizRuntime.note ? `<p class="quiz-q-note" role="status"><i class="bi bi-alarm" aria-hidden="true"></i> ${escapeHtml(quizRuntime.note)}</p>` : ""}
    ${questionTimer}
    <div class="quiz-attempt-prompt">${prompt}</div>
    ${q.imageDataUrl ? `<p><img src="${q.imageDataUrl}" alt="question image" class="quiz-attempt-image"></p>` : ""}
    <div class="quiz-options-list">${options}</div>
    ${closed ? "<p class='quiz-q-over'><i class='bi bi-alarm' aria-hidden='true'></i> The time for this question is over. It is closed.</p>"
      : locked ? "<p class='meta'><i class='bi bi-lock' aria-hidden='true'></i> Answer saved. It cannot be changed.</p>"
      : q.type === "theory" ? (limitSeconds ? "<p class='meta'>When the time of this question ends, what you have written is kept and the question closes.</p>" : "")
      : `<p class='meta'>Choose carefully: an answer cannot be changed once selected. The time keeps running if you go to another question.</p>`}
    <div class="quiz-attempt-actions">
      <button id="prevQBtn" type="button" ${isFirst ? "disabled" : ""}><i class="bi bi-arrow-left" aria-hidden="true"></i> Previous</button>
      ${isLast
        ? `<button id="submitQuizBtn" type="button" class="quiz-submit-btn"><i class="bi bi-check2-circle" aria-hidden="true"></i> Submit quiz</button>`
        : `<button id="nextQBtn" type="button" class="quiz-next-btn">Next <i class="bi bi-arrow-right" aria-hidden="true"></i></button>`}
    </div>
    <div class="quiz-nav" aria-label="Jump to a question">${dots}</div>
    <div class="quiz-nav-foot">
      ${quizRuntime.antiCheat ? `<span class="meta"><i class="bi bi-shield-exclamation" aria-hidden="true"></i> Stay on this screen. Every time you leave it, copy or paste, you get a warning. The quiz stops at warning ${limit}.</span>` : "<span></span>"}
      ${isLast ? "" : `<button id="submitQuizBtn" type="button" class="quiz-submit-early">Finish and submit</button>`}
    </div>
  </article>`;
  paintQuizTimers();
  if (q.type === "theory") {
    guardTypedOnly(qs("#theoryAnswer"), {
      onText: (value) => {
        if (!quizRuntime || quizRuntime.questionClosed[at]) return;
        quizRuntime.answers[at] = value;
        persistQuizRuntime();
        const msg = qs("#pasteMsg");
        if (msg) msg.textContent = "";
      },
      onBlocked: (e) => {
        const text = "Pasting is not allowed. Type the answer yourself.";
        const msg = qs("#pasteMsg");
        if (msg) msg.textContent = text;
        // With anti-cheat on, a paste already shows its own warning.
        if ((quizRuntime?.antiCheat && e.type === "paste") || Date.now() - pasteNoticeAt < 5000) return;
        pasteNoticeAt = Date.now();
        notify(text, "bad");
      },
    });
  } else {
    qsa('input[name="qopt"]').forEach((r) => r.addEventListener("change", (e) => {
      if (quizRuntime.lockedMcq[quizRuntime.idx] || quizRuntime.questionClosed[quizRuntime.idx]) return;
      quizRuntime.answers[quizRuntime.idx] = normalizeMcqKey(e.target.value);
      quizRuntime.lockedMcq[quizRuntime.idx] = true;
      persistQuizRuntime();
      renderQuizAttemptArea();
    }));
  }
  const goTo = (index) => {
    quizRuntime.note = "";
    quizRuntime.idx = Math.min(Math.max(0, index), quizRuntime.quiz.questions.length - 1);
    persistQuizRuntime();
    renderQuizAttemptArea();
    showQuestionStart();
  };
  qs("#prevQBtn")?.addEventListener("click", () => goTo(quizRuntime.idx - 1));
  qs("#nextQBtn")?.addEventListener("click", () => goTo(quizRuntime.idx + 1));
  qsa("[data-goto-q]").forEach((b) => b.addEventListener("click", () => goTo(Number(b.dataset.gotoQ))));
  qs("#submitQuizBtn")?.addEventListener("click", () => submitQuiz());
}

async function updateProgress(classId, delta) {
  const progressId = `${classId}_${keyForDoc(state.student.key)}`;
  const progressRef = doc(db, "studentProgress", progressId);
  const snap = await getDoc(progressRef);
  const base = snap.exists() ? snap.data() : { points: 0, quizCount: 0, assignmentCount: 0, badges: [] };
  const next = {
    classId,
    studentKey: state.student.key,
    studentName: state.student.name,
    points: Number(base.points || 0) + Number(delta.points || 0),
    quizCount: Number(base.quizCount || 0) + Number(delta.quizCount || 0),
    assignmentCount: Number(base.assignmentCount || 0) + Number(delta.assignmentCount || 0),
    badges: [],
    updatedAt: serverTimestamp(),
  };
  next.badges = BADGE_RULES.filter((r) => r.when(next)).map((r) => r.title);
  return { progressRef, next };
}

async function submitQuiz({ skipConfirm = false, reason = "manual" } = {}) {
  if (!quizRuntime || quizRuntime.submitting) return;
  const runtime = quizRuntime;
  if (!skipConfirm) {
    if (runtime.confirming) return;
    runtime.confirming = true;
    const total = runtime.quiz.questions.length;
    const answered = runtime.answers.filter((a) => a !== null && String(a).trim() !== "").length;
    const unanswered = total - answered;
    const ok = await confirmDialog({
      title: "Submit your quiz?",
      body: `<p>You answered <strong>${answered} of ${total}</strong> questions.</p>
        ${unanswered > 0 ? `<p class="bad"><strong>${unanswered} question${unanswered === 1 ? " is" : "s are"} not answered.</strong></p>` : "<p class='ok'>All questions are answered.</p>"}
        <p class="meta">You cannot change your answers after submitting.</p>`,
      okText: "Submit quiz",
      cancelText: "Keep working",
    });
    runtime.confirming = false;
    if (!ok || quizRuntime !== runtime || runtime.submitting) return;
  }
  document.querySelector(".dialog-backdrop")?.remove();
  runtime.submitting = true;
  const quiz = runtime.quiz;
  const answers = [...runtime.answers];
  if (runtime.stopped) reason = "anti_cheat";
  else if (runtime.endReason) reason = runtime.endReason;
  const submitBtns = qsa("#submitQuizBtn, #nextQBtn, #prevQBtn, #quizResendBtn");
  submitBtns.forEach((b) => { b.disabled = true; });
  const statusEl = qs("#quizAntiCheatMsg");
  if (statusEl) { statusEl.className = "meta"; statusEl.textContent = runtime.stopped || runtime.endReason ? "Sending your answers..." : "Submitting your answers..."; }
  // One fixed document id per attempt, so sending twice (slow network, retry) can never create two attempts.
  const attemptRef = doc(db, "quizAttempts", `${quiz.id}_${keyForDoc(state.student.key)}_n${runtime.attemptSeq}`);
  try {
    // The page does not know the right answers. The server marks the attempt after it is saved (api/quiz-mark.js).
    const totalGradable = quiz.questions.filter((q) => q.type !== "theory").length;
    const totalTheoryPossible = quiz.questions
      .filter((q) => q.type === "theory")
      .reduce((sum, q) => sum + Number(q.maxMarks || 5), 0);
    const totalPossible = totalGradable + totalTheoryPossible;
    const analyticsRef = doc(db, "quizAnalytics", quiz.id);

    // If anti-cheat is enabled, lock the quiz for this student if violations detected
    const antiCheatTriggered = Number(runtime.violations || 0) > 0;
    const shouldLock = !!runtime.antiCheat && antiCheatTriggered;
    // A quiz that was stopped or ran out of time ended at that moment, however long sending takes afterwards.
    const endedAtMs = runtime.stoppedAtMs || Math.min(serverNow(), Math.max(runtime.endAtMs, runtime.startedAtMs));
    const durationSec = Math.max(0, Math.round((endedAtMs - runtime.startedAtMs) / 1000));
    const awayMs = Number(runtime.awayMs || 0) + (runtime.awaySinceMs ? Math.max(0, Math.min(Date.now() - runtime.awaySinceMs, endedAtMs - runtime.startedAtMs)) : 0);
    const attemptData = {
      quizId: quiz.id,
      classId: quiz.classId,
      teacherId: quiz.teacherId,
      attemptNo: runtime.attemptNo,
      studentKey: state.student.key,
      studentName: state.student.name,
      studentRollNo: state.student.rollNo,
      answers,
      theoryScore: 0,
      theoryPending: totalTheoryPossible > 0,
      totalGradable,
      totalTheoryPossible,
      totalPossible,
      antiCheatEnabled: !!runtime.antiCheat,
      antiCheatLimit: runtime.antiCheatLimit,
      antiCheatTriggered,
      locked: shouldLock,
      antiCheatViolationCount: runtime.violations || 0,
      focusLossCount: (runtime.violationLog || []).filter((v) => v.leave).length,
      timeAwaySec: Math.round(awayMs / 1000),
      violationLog: (runtime.violationLog || []).map((v) => ({ r: v.r, t: v.t, ...(v.a !== undefined ? { a: v.a } : {}) })),
      startedAtMs: runtime.startedAtMs,
      durationSec,
      timeAllowedSec: Math.round(quizDurationMs(quiz) / 1000),
      submitReason: reason,
      client: document.documentElement.classList.contains("in-app") ? "app" : "web",
    };

    let alreadySaved = false;
    try {
      const progress = await updateProgress(quiz.classId, { points: POINTS.QUIZ_SUBMISSION, quizCount: 1 });
      const batch = writeBatch(db);
      batch.set(attemptRef, { ...attemptData, submittedAt: serverTimestamp() });
      batch.set(progress.progressRef, progress.next, { merge: true });
      await batch.commit();
    } catch (err) {
      // A retry after a lost reply: the first send may have gone through already.
      const existing = await getDoc(attemptRef).catch(() => null);
      if (!existing?.exists()) throw err;
      alreadySaved = true;
    }

    if (!alreadySaved) {
      try {
        await setDoc(analyticsRef, {
          quizId: quiz.id,
          classId: quiz.classId,
          teacherId: quiz.teacherId,
          attempts: increment(1),
          totalGradable,
          updatedAt: serverTimestamp(),
        }, { merge: true });
      } catch (err) {
        console.warn("Quiz analytics update failed:", err);
      }
    }

    clearSavedQuiz(quiz.id);
    clearQuizRuntime();
    state.quizAttempts = [...state.quizAttempts.filter((a) => a.id !== attemptRef.id), {
      id: attemptRef.id,
      ...attemptData,
      submittedAt: { seconds: Math.floor(Date.now() / 1000) },
    }];
    renderQuizzesList();
    const why = reason === "anti_cheat" ? "The quiz was stopped after too many anti-cheat warnings and your answers were submitted."
      : reason === "manual" ? "Your answers have been recorded."
      : reason === "question_timer" ? "The time of every question has ended, so your answers were submitted automatically."
      : "The quiz time is over, so your answers were submitted automatically.";
    qs("#quizAttemptArea").innerHTML = `<div class="quiz-done"><i class="bi bi-check-circle-fill" aria-hidden="true"></i><div><h4>Quiz submitted</h4><p>${why}${totalGradable ? ` <span id="quizDoneScore" role="status">${MARKS_COMING}</span>` : ""}${totalTheoryPossible ? " Short questions will be marked by your teacher." : ""}</p></div></div>`;
    qs("#quizAttemptArea").scrollIntoView({ block: "nearest" });
    notify("Quiz submitted. Your answers have been recorded.", "ok");
    renderMyClasses();
    loadGamification().catch(() => {});
    if (totalGradable) {
      requestQuizMarks({ attemptId: attemptRef.id }, 4).then((result) => {
        const el = qs("#quizDoneScore");
        if (el && result?.marking) el.innerHTML = `MCQ score: <strong>${result.marking.correct} / ${result.marking.mcqTotal}</strong>.`;
        else if (el) el.textContent = "Your marks will appear in the quiz list soon.";
      });
    }
  } catch (err) {
    runtime.submitting = false;
    runtime.autoRetryAtMs = serverNow() + 6000;
    const auto = reason !== "manual";
    const text = `Could not submit${err?.code ? ` (${err.code})` : ""}. Your answers are saved on this device. Check your internet connection${auto ? "; trying again in a few seconds." : " and press Submit again."}`;
    if (quizRuntime === runtime) {
      renderQuizAttemptArea();
      const msg = qs("#quizAntiCheatMsg");
      if (msg) { msg.className = "bad"; msg.textContent = text; }
      const resend = qs("#quizResendBtn");
      if (resend) resend.hidden = false;
    }
    if (!auto) notify(text, "bad");
  }
}

// The server marks MCQs, because the right answers are not on this page. { attemptId } marks one attempt of this
// student. { quizId } locks away the answers of a quiz that was saved the old way and marks its attempts.
async function requestQuizMarks(body, tries = 1) {
  for (let i = 0; i < tries; i += 1) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 2000 * i));
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) return null;
      const res = await fetch("/api/quiz-mark", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const result = await res.json().catch(() => null);
      if (res.ok && result) {
        const row = result.marking && state.quizAttempts.find((a) => a.id === body.attemptId);
        if (row) { row.marking = result.marking; if (!quizRuntime) renderQuizzesList(); }
        return result;
      }
      if (res.status < 500 && res.status !== 429) return null; // asking again gives the same answer
    } catch {
      // no internet at this moment: try again
    }
  }
  return null;
}

// Attempts that are not marked yet (the page was closed right after sending, or no internet), and quizzes saved
// the old way. Each is asked for once per visit.
const marksAskedFor = new Set();
async function requestMissingMarks() {
  const jobs = [
    ...state.quizzes.filter((q) => serverNow() >= LOCK_OLD_QUIZZES_FROM && carriesAnswers(q.questions)).map((q) => ({ quizId: q.id })),
    ...state.quizAttempts.filter((a) => {
      const quiz = state.quizzes.find((q) => q.id === a.quizId);
      return quiz && !carriesAnswers(quiz.questions) && !a.marking; // also when an old page saved 0, not knowing the answers
    }).map((a) => ({ attemptId: a.id })),
  ].filter((job) => !marksAskedFor.has(job.quizId || job.attemptId));
  jobs.forEach((job) => marksAskedFor.add(job.quizId || job.attemptId));
  for (const job of jobs) await requestQuizMarks(job);
}

async function loadQuizzesAndAttempts() {
  const [quizzes, attempts] = await Promise.all([fetchForClasses("quizzes"), fetchMine("quizAttempts")]);
  state.quizzes = quizzes.filter((q) => q.status !== "archived");
  state.quizAttempts = attempts;
  renderQuizzesList();
  renderMyClasses();
  requestMissingMarks();
}

async function loadAssignments() {
  const [assignments, submissions] = await Promise.all([fetchForClasses("assignments"), fetchMine("assignmentSubmissions")]);
  state.assignments = assignments.sort((a, b) => (a.assignmentNumber || 0) - (b.assignmentNumber || 0));
  state.submissions = submissions;
  renderAssignments();
  renderMyClasses();
}

// AI-content check shown to the student: Claude's estimate of how much of the work looks AI-generated.
function aiContentHtml(sub) {
  if (!sub || sub.aiWritingPercent === undefined || sub.aiWritingPercent === null) return "";
  const pct = Math.max(0, Math.min(100, Math.round(Number(sub.aiWritingPercent) || 0)));
  const level = pct >= 60 ? "High" : (pct >= 30 ? "Medium" : "Low");
  const tone = pct >= 60 ? "high" : (pct >= 30 ? "medium" : "low");
  return `<div class="ai-content ai-content-${tone}">
      <div class="ai-content-head"><span>AI-content check</span><strong>${pct}% · ${level}</strong></div>
      <div class="ai-content-bar"><span style="width:${pct}%"></span></div>
      <p>Estimated share of your work that looks AI-generated (e.g. ChatGPT). It is an estimate, not proof; your teacher reviews it${pct >= 30 ? " and may ask you to explain your work" : ""}.</p>
    </div>`;
}

// Ask the server to AI-mark a fresh submission. Best effort: if instant marking is off or fails,
// the teacher still marks it, so the student just sees "Waiting for marking".
async function requestInstantAiMark(submissionId) {
  state.aiMarkingInProgress = { ...(state.aiMarkingInProgress || {}), [submissionId]: true };
  renderAssignments();
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    await fetch("/api/grade", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ submissionId }),
    });
  } catch {
    // ignore: the teacher will mark it
  } finally {
    delete state.aiMarkingInProgress[submissionId];
    await loadAssignments();
  }
}

function renderAssignments() {
  const classId = qs("#assignmentClassFilter").value;
  const rows = state.assignments.filter((a) => !classId || a.classId === classId);
  qs("#studentAssignmentsList").innerHTML = rows.map((a) => {
    const subId = `${a.id}_${keyForDoc(state.student.key)}`;
    const submitted = state.submissions.find((s) => s.id === subId);
    const className = state.classes.find((c) => c.id === a.classId)?.name || a.classId;
    const total = Number(a.totalMarks) || 0;
    const returned = submitted && submitted.status === "reviewed" && submitted.grade !== undefined && submitted.grade !== null;
    const provisional = submitted && !returned && submitted.aiStatus === "provisional" && submitted.aiMarks !== undefined;
    const marking = submitted && state.aiMarkingInProgress?.[submitted.id];
    const outOf = (n) => `${escapeHtml(String(n))}${total ? ` / ${total}` : ""}`;
    return `<article class="item">
      <h4>${escapeHtml(a.title)} (A${a.assignmentNumber})</h4>
      <p class="meta">${escapeHtml(className)} | Deadline: ${fmtDate(a.deadline)}${total ? ` | Marks: ${total}` : ""}</p>
      ${a.description ? `<details><summary>Tasks and what to submit</summary><div class="assignment-brief">${escapeHtml(a.description).replace(/\n/g, "<br>")}</div></details>` : ""}
      ${submitted ? `<p class="ok">Submitted (${fmtDate(submitted.submittedAt)})</p>
        ${returned ? `<div class="mark-box mark-final">
            <div class="mark-head"><span class="mark-label">Final mark</span><span class="mark-tag">Checked by teacher</span></div>
            <div class="mark-value">${outOf(submitted.grade)}</div>
            ${submitted.feedback ? `<p><strong>Feedback:</strong> ${escapeHtml(submitted.feedback)}</p>` : ""}
            ${aiContentHtml(submitted)}
          </div>` : ""}
        ${provisional ? `<div class="mark-box mark-ai">
            <div class="mark-head"><span class="mark-label">AI mark (provisional)</span><span class="mark-tag">Not final</span></div>
            <div class="mark-value">${outOf(submitted.aiMarks)}</div>
            ${submitted.aiFeedback ? `<p><strong>AI feedback:</strong> ${escapeHtml(submitted.aiFeedback)}</p>` : ""}
            ${aiContentHtml(submitted)}
            <p class="mark-note">This mark was given by AI (Claude). Your teacher will review it and may change it. The final mark appears here once your teacher returns it.</p>
          </div>` : ""}
        ${marking ? `<p class="meta"><i class="bi bi-hourglass-split" aria-hidden="true"></i> AI is checking your work. This can take a minute...</p>` : ""}
        ${!returned && !provisional && !marking ? `<p class="meta">Waiting for marking.</p>` : ""}` : `
        <input data-ass-file="${a.id}" type="file" />
        <button data-ass-submit="${a.id}" type="button">Upload Assignment</button>
      `}
    </article>`;
  }).join("") || "<p>No assignments available.</p>";

  qsa("[data-ass-submit]").forEach((btn) => btn.addEventListener("click", async () => {
    const assignmentId = btn.dataset.assSubmit;
    const assignment = state.assignments.find((a) => a.id === assignmentId);
    const fileInput = qs(`[data-ass-file="${assignmentId}"]`);
    const file = fileInput?.files?.[0];
    if (!assignment) return notify("Assignment not found.");
    if (!file) return notify("Choose a file first.");
    if (file.size > 10 * 1024 * 1024) return notify("Max file size is 10MB.");
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Uploading...";
    try {
      const withTimeout = async (promise, ms, label) => {
        let timer = null;
        try {
          return await Promise.race([
            promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      let fileUrl = null;
      let filePath = null;
      let fileId = null;
      try {
        btn.textContent = "Uploading to storage...";
        const storageRef = ref(storage, `assignments/${assignmentId}/${Date.now()}_${file.name}`);
        await withTimeout(uploadBytes(storageRef, file), 15000, "Storage upload");
        fileUrl = await withTimeout(getDownloadURL(storageRef), 10000, "Get download URL");
        filePath = storageRef.fullPath;
      } catch {
        btn.textContent = "Storage failed, using fallback...";
        const firestoreFile = await uploadFileToFirestore(file, {
          module: "assignment",
          assignmentId,
          classId: assignment.classId,
          studentKey: state.student.key,
        });
        fileId = firestoreFile.fileId;
      }

      if (!fileUrl && !fileId) {
        throw new Error("Could not upload file to storage or fallback.");
      }

      btn.textContent = "Saving submission...";
      const subId = `${assignmentId}_${keyForDoc(state.student.key)}`;
      await setDoc(doc(db, "assignmentSubmissions", subId), {
        assignmentId,
        classId: assignment.classId,
        teacherId: assignment.teacherId,
        studentKey: state.student.key,
        studentName: state.student.name,
        studentRollNo: state.student.rollNo,
        fileName: file.name,
        fileUrl,
        filePath,
        fileId,
        status: "submitted",
        submittedAt: serverTimestamp(),
      });
      const progress = await updateProgress(assignment.classId, { points: POINTS.ASSIGNMENT_SUBMISSION, assignmentCount: 1 });
      await setDoc(progress.progressRef, progress.next, { merge: true });
      btn.textContent = "Done";
      await loadAssignments();
      await loadGamification();
      requestInstantAiMark(subId);
    } catch (err) {
      notify(`Assignment upload failed: ${err.message || "Unknown error"}`);
    } finally {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }));
}

async function postThread(e) {
  e.preventDefault();
  const classId = qs("#threadClassId").value;
  await addDoc(collection(db, "discussionThreads"), {
    classId,
    title: qs("#threadTitle").value.trim(),
    body: qs("#threadBody").value.trim(),
    createdByRole: "student",
    createdByName: state.student.name,
    studentKey: state.student.key,
    isAnnouncement: false,
    createdAt: serverTimestamp(),
  });
  e.target.reset();
  state.threadPage = 0;
  state.threadCursors = [];
  await loadThreads();
}

async function loadThreads(direction = "first") {
  const classId = qs("#threadClassId").value;
  if (!classId) return;
  let q = query(
    collection(db, "discussionThreads"),
    where("classId", "==", classId),
    limit(20)
  );
  if (direction === "next" && state.lastThreadDoc) {
    q = query(
      collection(db, "discussionThreads"),
      where("classId", "==", classId),
      startAfter(state.lastThreadDoc),
      limit(20)
    );
  }
  if (direction === "prev" && state.threadPage > 0) {
    state.threadPage -= 1;
    const cursor = state.threadCursors[state.threadPage - 1];
    q = cursor
      ? query(collection(db, "discussionThreads"), where("classId", "==", classId), startAfter(cursor), limit(20))
      : query(collection(db, "discussionThreads"), where("classId", "==", classId), limit(20));
  }

  const snap = await getDocs(q);
  if (direction === "next" && !snap.empty) {
    state.threadPage += 1;
    state.threadCursors[state.threadPage - 1] = state.lastThreadDoc;
  }
  state.threads = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
  state.lastThreadDoc = snap.docs[snap.docs.length - 1] || null;
  renderThreads();
}

async function renderThreads() {
  const repliesSnap = await getDocs(query(collection(db, "discussionReplies"), where("classId", "==", qs("#threadClassId").value)));
  const replies = repliesSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  qs("#threadsList").innerHTML = state.threads.map((t) => {
    const threadReplies = replies.filter((r) => r.threadId === t.id);
    const replyHtml = threadReplies.map((r) => `<p class="meta">${escapeHtml(r.createdByName)}: ${escapeHtml(r.body)}</p>`).join("");
    return `<article class="item">
      <h4>${t.isAnnouncement ? "[Announcement] " : ""}${escapeHtml(t.title)}</h4>
      <p>${escapeHtml(t.body)}</p>
      <p class="meta">${escapeHtml(t.createdByName)} | ${fmtDate(t.createdAt)}</p>
      <div>${replyHtml || "<p class='meta'>No replies</p>"}</div>
      <input data-reply-input="${t.id}" placeholder="Write a reply" />
      <button data-reply-btn="${t.id}" type="button">Reply</button>
    </article>`;
  }).join("") || "<p>No threads found.</p>";

  qsa("[data-reply-btn]").forEach((btn) => btn.addEventListener("click", async () => {
    const threadId = btn.dataset.replyBtn;
    const body = qs(`[data-reply-input="${threadId}"]`)?.value?.trim();
    if (!body) return;
    await addDoc(collection(db, "discussionReplies"), {
      threadId,
      classId: qs("#threadClassId").value,
      body,
      createdByRole: "student",
      createdByName: state.student.name,
      studentKey: state.student.key,
      createdAt: serverTimestamp(),
    });
    await loadThreads();
  }));
}

function buildEvaluationForm() {
  const cls = `<label class="eval-control">Class<select id="evalClassId" required>${classOptions(false)}</select></label>`;
  const identityChoice = `<label class="eval-anon"><input id="evalRevealIdentity" type="checkbox" /> Show my identity to teacher</label>`;
  const wantedOrder = ["professional", "availability", "evaluation", "general"];
  const orderedSections = wantedOrder
    .map((k) => EVALUATION_SECTIONS.find((sec) => sec.key === k))
    .filter(Boolean);
  const questionBlocks = orderedSections.map((sec) => {
    const qsHtml = sec.questions.map((q, i) => {
      const key = `${sec.key}_${i}`;
      const num = i + 1;
      return `<label class="eval-row">
        <span class="eval-q-index">${num}</span>
        <span class="eval-q-text">${escapeHtml(q)}</span>
        <select data-eval-q="${key}" required>
          <option value="">Select rating</option>
          <option value="1">Poor</option>
          <option value="2">Satisfactory</option>
          <option value="3">Average</option>
          <option value="4">Good</option>
          <option value="5">Excellent</option>
        </select>
      </label>`;
    }).join("");
    return `<section class="eval-block">
      <h4>${escapeHtml(sec.title)}</h4>
      ${qsHtml}
    </section>`;
  }).join("");
  const commentBlock = `<label class="eval-comment">Final Comment (Required)
    <textarea id="evalComment" rows="4" placeholder="You may add any suggestions to improve quality of course and teacher." required></textarea>
  </label>
  <p class="meta eval-note">Evaluation is optional and separate from quiz submission.</p>`;
  qs("#evaluationForm").innerHTML = `<div class="eval-top">
    ${cls}
    ${identityChoice}
  </div>
  <div class="eval-grid eval-grid-4">${questionBlocks}</div>
  ${commentBlock}
  <button class="eval-submit-btn" type="submit">Submit Evaluation</button>`;
  qs("#evaluationForm").addEventListener("submit", submitEvaluation);
}

async function submitEvaluation(e) {
  e.preventDefault();
  try {
    const classId = qs("#evalClassId").value;
    const klass = state.classes.find((c) => c.id === classId);
    if (!klass) return;
    const questionScores = {};
    qsa("[data-eval-q]").forEach((el) => {
      questionScores[el.dataset.evalQ] = Number(el.value);
    });
    if (Object.values(questionScores).some((v) => !v)) return notify("Rate every question.");
    const comment = qs("#evalComment").value.trim();
    if (!comment) return notify("Comment is required.");
    const evalId = `${classId}_${keyForDoc(state.student.key)}`;
    const evalRef = doc(db, "evaluations", evalId);
    const auditRef = doc(db, "evaluationAudits", evalId);
    const statsRef = doc(db, "evaluationStats", classId);

    const revealIdentity = !!qs("#evalRevealIdentity")?.checked;
    const anonymous = !revealIdentity;
    const batch = writeBatch(db);
    batch.set(evalRef, {
      classId,
      teacherId: klass.teacherId,
      anonymous,
      studentKey: anonymous ? null : state.student.key,
      studentName: anonymous ? null : state.student.name,
      studentRollNo: anonymous ? null : state.student.rollNo,
      questionScores,
      comment,
      submittedAt: serverTimestamp(),
    });
    batch.set(auditRef, {
      evaluationId: evalId,
      classId,
      teacherId: klass.teacherId,
      studentKey: state.student.key,
      studentName: state.student.name,
      studentRollNo: state.student.rollNo,
      submittedAt: serverTimestamp(),
    });
    const questionTotalsUpdate = {};
    for (const [k, v] of Object.entries(questionScores)) {
      questionTotalsUpdate[k] = increment(Number(v) || 0);
    }
    const statsUpdate = {
      classId,
      teacherId: klass.teacherId,
      count: increment(1),
      questionTotals: questionTotalsUpdate,
      updatedAt: serverTimestamp(),
    };
    batch.set(statsRef, statsUpdate, { merge: true });
    await batch.commit();
    qs("#evaluationMsg").textContent = "Evaluation submitted.";
    e.target.reset();
  } catch (err) {
    if (String(err?.code || "").includes("permission-denied")) {
      qs("#evaluationMsg").textContent = "You already submitted evaluation for this class.";
      return;
    }
    qs("#evaluationMsg").textContent = err?.message || "Could not submit evaluation.";
  }
}

async function generateCertificate() {
  const classId = qs("#certificateClassId").value;
  const classInfo = state.classes.find((c) => c.id === classId);
  if (!classInfo) return;
  const publishedQuizSnap = await getDocs(query(collection(db, "quizzes"), where("classId", "==", classId), where("status", "==", "published")));
  const attemptsSnap = await getDocs(query(collection(db, "quizAttempts"), where("classId", "==", classId), where("studentKey", "==", state.student.key)));
  const assignmentSnap = await getDocs(query(collection(db, "assignments"), where("classId", "==", classId)));
  const submissionSnap = await getDocs(query(collection(db, "assignmentSubmissions"), where("classId", "==", classId), where("studentKey", "==", state.student.key)));

  const eligible = attemptsSnap.size >= publishedQuizSnap.size && submissionSnap.size >= assignmentSnap.size && (publishedQuizSnap.size + assignmentSnap.size) > 0;
  if (!eligible) {
    qs("#certificateMsg").textContent = "Not eligible yet. Complete all published quizzes and assignments.";
    return;
  }
  const certId = `${classId}_${keyForDoc(state.student.key)}`;
  await setDoc(doc(db, "certificates", certId), {
    classId,
    className: classInfo.name,
    studentKey: state.student.key,
    studentName: state.student.name,
    studentRollNo: state.student.rollNo,
    issuedAt: serverTimestamp(),
  }, { merge: true });
  qs("#certificateMsg").innerHTML = `Certificate generated. <a target="_blank" href="./certificate.html?certId=${encodeURIComponent(certId)}">Open Certificate</a>`;
}

async function loadGamification() {
  const ids = state.classes.map((c) => `${c.id}_${keyForDoc(state.student.key)}`);
  let points = 0;
  const badges = new Set();
  const snaps = await Promise.all(ids.map((id) => getDoc(doc(db, "studentProgress", id)).catch(() => null)));
  for (const snap of snaps) {
    if (!snap?.exists()) continue;
    const p = snap.data();
    points += Number(p.points || 0);
    (p.badges || []).forEach((b) => badges.add(b));
  }
  state.points = points;
  qs("#gamificationView").innerHTML = `<div class="stat-grid compact">
    <div class="stat-tile"><i class="bi bi-trophy" aria-hidden="true"></i><div><span class="stat-value">${points}</span><span class="stat-label">Points</span></div></div>
    <div class="stat-tile"><i class="bi bi-award" aria-hidden="true"></i><div><span class="stat-value">${badges.size}</span><span class="stat-label">Badges</span></div></div>
  </div>
  <div class="badge-row">${Array.from(badges).map((b) => `<span class="pill pill-accent"><i class="bi bi-patch-check" aria-hidden="true"></i> ${escapeHtml(b)}</span>`).join("") || '<p class="meta">No badges yet. Submit quizzes and assignments to earn them.</p>'}</div>`;
  renderMyClasses();
}

function wirePasswordChange() {
  const form = qs("#studentPasswordForm");
  const msg = qs("#studentPasswordMsg");
  const note = qs("#passwordPolicyNote");
  if (!form || !msg) return;
  if (state.student.mustChangePassword && note) {
    note.innerHTML = "<strong>Action required:</strong> change your temporary password before continuing regular usage.";
  }
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const current = qs("#currentStudentPassword").value;
    const next = qs("#newStudentPassword").value;
    const confirm = qs("#confirmStudentPassword").value;
    if (next.length < 6) {
      msg.textContent = "New password must be at least 6 characters.";
      return;
    }
    if (next !== confirm) {
      msg.textContent = "New password and confirmation do not match.";
      return;
    }
    if (next === current) {
      msg.textContent = "Use a different password than current.";
      return;
    }
    try {
      msg.textContent = "Updating password...";
      await changeStudentPassword(state.student.id, current, next);
      state.student.mustChangePassword = false;
      msg.textContent = "Password updated successfully.";
      form.reset();
    } catch (err) {
      msg.textContent = err?.message || "Could not change password.";
    }
  });
}

function wireStaticEvents() {
  qs("#lectureClassFilter").addEventListener("change", renderLectures);
  qs("#helpingClassFilter").addEventListener("change", renderHelpingMaterials);
  qs("#quizClassFilter").addEventListener("change", renderQuizzesList);
  qs("#assignmentClassFilter").addEventListener("change", renderAssignments);
  qs("#threadClassId").addEventListener("change", async () => {
    state.threadPage = 0;
    state.threadCursors = [];
    state.lastThreadDoc = null;
    await loadThreads();
  });
  qs("#threadForm").addEventListener("submit", postThread);
  qs("#prevThreadsBtn").addEventListener("click", async () => loadThreads("prev"));
  qs("#nextThreadsBtn").addEventListener("click", async () => loadThreads("next"));
  qs("#announceBtn").classList.add("hidden");
  qs("#generateCertificateBtn").addEventListener("click", generateCertificate);
  wirePasswordChange();
}

async function boot() {
  const clockReady = syncServerClock();
  state.student = await requireStudentSession();
  state.studentId = state.student.id || state.student.rollNo.trim().toLowerCase().replaceAll(" ", "_");
  qs("#whoami").textContent = `${state.student.name} (${state.student.rollNo})`;
  qs("#logoutBtn").addEventListener("click", async () => {
    if (quizRuntime && !confirm("A quiz is in progress. Log out anyway? Your answers so far stay saved on this device.")) return;
    await logoutStudent().catch(() => {});
    window.location.href = "./index.html";
  });
  // Buttons and filters work from the first moment, before the data has arrived.
  wireStaticEvents();

  const enrollmentSnap = await getDocs(query(collection(db, "enrollments"), where("studentId", "==", state.studentId)));
  state.enrollments = enrollmentSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  // Only this student's classes (not the whole classes collection).
  const classIds = [...new Set(state.enrollments.map((e) => e.classId).filter(Boolean))];
  const classSnaps = await Promise.all(classIds.map((id) => getDoc(doc(db, "classes", id)).catch(() => null)));
  state.classes = classSnaps.filter((snap) => snap?.exists()).map((snap) => ({ id: snap.id, ...snap.data() }))
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

  fillSelectors();
  renderMyClasses();
  buildEvaluationForm();
  // Everything else loads at the same time; each section appears as soon as its own data is in.
  const sections = [loadLectures, loadHelpingMaterials, loadQuizzesAndAttempts, loadAssignments, loadThreads, loadGamification];
  const results = await Promise.allSettled(sections.map((load) => load()));
  document.body.classList.remove("is-loading");
  const failed = results.find((r) => r.status === "rejected");
  if (failed) notify(`Some sections could not be loaded: ${failed.reason?.message || "network problem"}. Pull down or reload to try again.`, "bad");
  await clockReady;
  renderQuizzesList();
  setInterval(tickQuizList, 1000);
  resumeSavedQuiz();
  startLiveSync();
}

boot().catch((err) => {
  document.body.classList.remove("is-loading");
  if (!/session missing/i.test(err?.message || "")) notify(err.message, "bad");
});

// Real-time sync: a quiz published, an assignment posted or a mark given on the
// teacher's portal (or in the mobile app) shows up here without a refresh.
// Redraws wait while the student is taking a quiz.
function startLiveSync() {
  const classIds = state.classes.map((c) => c.id).slice(0, 30);
  if (!classIds.length) return;
  const inMyClasses = (name) => query(collection(db, name), where("classId", "in", classIds));
  const mine = (name) => query(collection(db, name), where("studentKey", "==", state.student.key));
  watchLive({
    quizzes: inMyClasses("quizzes"),
    assignments: inMyClasses("assignments"),
    lectures: inMyClasses("lectures"),
    helpingMaterials: inMyClasses("helpingMaterials"),
    quizAttempts: mine("quizAttempts"),
    assignmentSubmissions: mine("assignmentSubmissions"),
  }, async (changed) => {
    const has = (...names) => names.some((n) => changed.includes(n));
    if (has("quizzes", "quizAttempts")) await loadQuizzesAndAttempts();
    if (has("assignments", "assignmentSubmissions")) await loadAssignments();
    if (has("lectures")) await loadLectures();
    if (has("helpingMaterials")) await loadHelpingMaterials();
    if (has("quizAttempts", "assignmentSubmissions")) await loadGamification();
  }, { paused: () => !!quizRuntime });
}
