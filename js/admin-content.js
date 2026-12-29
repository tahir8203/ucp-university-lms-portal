// Admin "Teacher Content": read-only view of everything each teacher has in each class
// (students, lectures, helping material, assignments with submissions and marks,
// quizzes with questions and attempts). Data streams live from Firestore, so what a
// teacher or student changes on the portal or in the mobile app appears here at once.
import { qs, fmtDate, escapeHtml, formatFileSize } from "./utils.js";
import { db, collection, query, where, onSnapshot } from "./firebase.js";
import { fileHref } from "./fileStore.js";
import { quizPhase, syncServerClock, questionTimesText } from "./quiz-time.js";
import { withAnswers } from "./quiz-key.js";
import { attemptTotals } from "./quiz-review.js";

syncServerClock();

const SECTIONS = [
  { id: "overview", label: "Overview", icon: "bi-grid" },
  { id: "students", label: "Students", icon: "bi-people" },
  { id: "lectures", label: "Lectures", icon: "bi-play-btn" },
  { id: "materials", label: "Helping material", icon: "bi-folder2-open" },
  { id: "assignments", label: "Assignments", icon: "bi-journal-text" },
  { id: "quizzes", label: "Quizzes", icon: "bi-ui-checks" },
];

// Collections streamed for the selected class.
const STREAMS = ["enrollments", "lectures", "helpingMaterials", "assignments", "assignmentSubmissions", "quizzes", "quizKeys", "quizDrafts", "quizAttempts"];

const view = {
  teachers: [],
  classes: [],
  teacherId: "",
  classId: "",
  section: "overview",
  assignmentId: "",
  quizId: "",
  data: {},
  unsubs: [],
  renderTimer: null,
  loaded: new Set(),
};

export function initTeacherContent({ teachers, classes }) {
  view.teachers = [...teachers].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  view.classes = [...classes].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  const withClasses = view.teachers.filter((t) => view.classes.some((c) => c.teacherId === t.id));
  if (!view.teacherId || !view.teachers.some((t) => t.id === view.teacherId)) view.teacherId = (withClasses[0] || view.teachers[0])?.id || "";
  const teacherClasses = classesOf(view.teacherId);
  if (!teacherClasses.some((c) => c.id === view.classId)) selectClass(teacherClasses[0]?.id || "");
  else render();
  wire();
}

function classesOf(teacherId) {
  return view.classes.filter((c) => c.teacherId === teacherId);
}

function teacherName(id) {
  return view.teachers.find((t) => t.id === id)?.name || "Unknown teacher";
}

function selectClass(classId) {
  view.unsubs.forEach((u) => u());
  view.unsubs = [];
  view.classId = classId;
  view.data = {};
  view.loaded = new Set();
  view.assignmentId = "";
  view.quizId = "";
  if (!classId) { render(); return; }
  STREAMS.forEach((name) => {
    const unsub = onSnapshot(query(collection(db, name), where("classId", "==", classId)), (snap) => {
      view.data[name] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      view.loaded.add(name);
      scheduleRender();
    }, (err) => {
      view.data[name] = [];
      view.loaded.add(name);
      console.warn(`Teacher content: ${name} failed`, err);
      scheduleRender();
    });
    view.unsubs.push(unsub);
  });
  render();
}

function scheduleRender() {
  clearTimeout(view.renderTimer);
  view.renderTimer = setTimeout(render, 250);
}

const list = (name) => view.data[name] || [];
const tsSec = (t) => Number(t?.seconds || 0) || (t ? Math.floor(new Date(t).getTime() / 1000) : 0);
const hasGrade = (s) => s.grade !== undefined && s.grade !== null && s.grade !== "";

function menu(label, items, activeId, attr) {
  return `<div class="ws-menu">
    <span class="ws-menu-label">${escapeHtml(label)}</span>
    <div class="item-tabs" role="tablist">${items.map((it) => `<button type="button" role="tab" aria-selected="${it.id === activeId}" class="item-tab${it.id === activeId ? " active" : ""}" data-${attr}="${escapeHtml(it.id)}">
      <span class="item-tab-top"><span class="item-tab-name">${escapeHtml(it.name)}</span>${it.badge ? `<span class="status-badge tone-${escapeHtml(it.tone || "slate")}">${escapeHtml(it.badge)}</span>` : ""}</span>
      <span class="item-tab-meta">${escapeHtml(it.meta || "")}</span>
    </button>`).join("")}</div>
  </div>`;
}

function tiles(items) {
  return `<div class="stat-tiles">${items.map((t) => `<div class="stat-tile${t.tone ? ` tone-${t.tone}` : ""}">
    <span class="stat-value">${escapeHtml(String(t.value))}</span>
    <span class="stat-label">${escapeHtml(t.label)}</span>
  </div>`).join("")}</div>`;
}

function filesHtml(files = []) {
  if (!files.length) return "";
  return `<ul class="lecture-file-list">${files.map((f) => `<li><a href="${escapeHtml(fileHref(f))}" target="_blank" rel="noopener">${escapeHtml(f.name || "file")}</a> <span class="meta">${escapeHtml(formatFileSize(f.size))}</span></li>`).join("")}</ul>`;
}

function render() {
  const root = qs("#teacherContentRoot");
  if (!root) return;
  const teachers = view.teachers.map((t) => ({ id: t.id, name: t.name || t.email || t.id, meta: `${classesOf(t.id).length} class(es)` }));
  const classes = classesOf(view.teacherId).map((c) => ({ id: c.id, name: c.name || c.id, meta: [c.subject, c.semester].filter(Boolean).join(" · ") }));
  const loading = view.classId && view.loaded.size < STREAMS.length;
  root.innerHTML = `
    ${teachers.length ? menu("Teacher", teachers, view.teacherId, "tc-teacher") : "<p class='ws-empty'>No approved teachers yet.</p>"}
    ${view.teacherId ? (classes.length ? menu("Class", classes, view.classId, "tc-class") : "<p class='ws-empty'>This teacher has no classes yet.</p>") : ""}
    ${view.classId ? `
      <div class="ws-menu"><span class="ws-menu-label">Show</span>
        <div class="class-tabs" role="tablist">${SECTIONS.map((s) => `<button type="button" role="tab" aria-selected="${s.id === view.section}" class="class-tab${s.id === view.section ? " active" : ""}" data-tc-section="${s.id}"><span class="class-tab-name"><i class="bi ${s.icon}" aria-hidden="true"></i> ${escapeHtml(s.label)}</span></button>`).join("")}</div>
      </div>
      <div class="ws-detail">${loading ? "<p class='meta'>Loading class data…</p>" : sectionHtml()}</div>` : ""}`;
}

function sectionHtml() {
  switch (view.section) {
    case "students": return studentsHtml();
    case "lectures": return lecturesHtml();
    case "materials": return materialsHtml();
    case "assignments": return assignmentsHtml();
    case "quizzes": return quizzesHtml();
    default: return overviewHtml();
  }
}

function overviewHtml() {
  const klass = view.classes.find((c) => c.id === view.classId) || {};
  const subs = list("assignmentSubmissions");
  const published = list("quizzes").filter((q) => q.status === "published");
  return `<div class="ws-detail-head"><div>
      <span class="ws-eyebrow">${escapeHtml(teacherName(view.teacherId))}</span>
      <h3>${escapeHtml(klass.name || "Class")}</h3>
      <p class="meta">${escapeHtml([klass.subject, klass.semester].filter(Boolean).join(" · "))}</p>
    </div></div>
    ${tiles([
      { value: list("enrollments").length, label: "Students" },
      { value: list("lectures").length, label: "Lectures" },
      { value: list("assignments").length, label: "Assignments" },
      { value: subs.length, label: "Submissions" },
      { value: subs.filter(hasGrade).length, label: "Marked", tone: "green" },
      { value: `${published.length}/${list("quizzes").length + list("quizDrafts").length}`, label: "Quizzes published" },
      { value: list("quizAttempts").length, label: "Quiz attempts" },
    ])}
    <p class="ws-note">Read-only view. Updates live as the teacher or students work on the portal or in the mobile app.</p>`;
}

function studentsHtml() {
  const rows = list("enrollments").slice().sort((a, b) => String(a.rollNo).localeCompare(String(b.rollNo)));
  if (!rows.length) return "<p class='ws-empty'>No students enrolled.</p>";
  return `<div class="table-wrap"><table class="ws-table"><thead><tr><th>#</th><th>Roll No</th><th>Name</th><th>Enrolled</th></tr></thead><tbody>
    ${rows.map((e, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(e.rollNo || "")}</td><td>${escapeHtml(e.studentName || "")}</td><td>${fmtDate(e.createdAt)}</td></tr>`).join("")}
  </tbody></table></div>`;
}

function lecturesHtml() {
  const rows = list("lectures").slice().sort((a, b) => Number(a.lectureNumber || 0) - Number(b.lectureNumber || 0) || String(a.date || "").localeCompare(String(b.date || "")));
  if (!rows.length) return "<p class='ws-empty'>No lectures recorded.</p>";
  return rows.map((l, i) => `<article class="item">
      <h4>Lecture ${escapeHtml(String(l.lectureNumber || i + 1))}: ${escapeHtml(l.title || "")}</h4>
      <p class="meta">${escapeHtml(l.date || "")}${l.topics ? ` · ${escapeHtml(l.topics)}` : ""}</p>
      ${filesHtml(l.files)}
      ${l.videoLink ? `<p><a href="${escapeHtml(l.videoLink)}" target="_blank" rel="noopener">Video link</a></p>` : ""}
    </article>`).join("");
}

function materialsHtml() {
  const rows = list("helpingMaterials").slice().sort((a, b) => tsSec(b.createdAt) - tsSec(a.createdAt));
  if (!rows.length) return "<p class='ws-empty'>No helping material shared.</p>";
  return rows.map((m) => `<article class="item">
      <h4>${escapeHtml(m.title || "Material")}</h4>
      ${m.description ? `<p>${escapeHtml(m.description)}</p>` : ""}
      ${filesHtml(m.files)}
      <p class="meta">${fmtDate(m.createdAt)}</p>
    </article>`).join("");
}

function assignmentsHtml() {
  const assignments = list("assignments").slice().sort((a, b) => Number(a.assignmentNumber || 0) - Number(b.assignmentNumber || 0));
  if (!assignments.length) return "<p class='ws-empty'>No assignments posted.</p>";
  if (!assignments.some((a) => a.id === view.assignmentId)) view.assignmentId = assignments[0].id;
  const subs = list("assignmentSubmissions");
  const items = assignments.map((a) => {
    const s = subs.filter((x) => x.assignmentId === a.id);
    const marked = s.filter(hasGrade).length;
    return { id: a.id, name: `Assignment ${a.assignmentNumber ?? ""}`, meta: `${s.length} submitted · ${marked} marked`, badge: a.deadline ? `Due ${fmtDate(a.deadline)}` : "", tone: "blue" };
  });
  const a = assignments.find((x) => x.id === view.assignmentId);
  const enrolled = list("enrollments").slice().sort((x, y) => String(x.rollNo).localeCompare(String(y.rollNo)));
  const mySubs = subs.filter((x) => x.assignmentId === a.id);
  const byRoll = new Map(mySubs.map((x) => [String(x.studentRollNo || "").toUpperCase(), x]));
  const rows = enrolled.map((e) => ({ e, s: byRoll.get(String(e.rollNo || "").toUpperCase()) }));
  mySubs.filter((x) => !enrolled.some((e) => String(e.rollNo || "").toUpperCase() === String(x.studentRollNo || "").toUpperCase()))
    .forEach((s) => rows.push({ e: { rollNo: s.studentRollNo, studentName: s.studentName }, s }));
  const total = a.totalMarks || 20;
  return `${menu("Assignment", items, view.assignmentId, "tc-assignment")}
    <div class="ws-detail-head"><div>
      <h3>${escapeHtml(a.title || "")}</h3>
      <p class="meta">Total ${escapeHtml(String(total))} marks · Deadline ${fmtDate(a.deadline)}</p>
    </div></div>
    ${a.description ? `<details class="ws-section"><summary class="ws-section-title">Assignment brief</summary><p style="white-space:pre-wrap">${escapeHtml(a.description)}</p></details>` : ""}
    ${tiles([
      { value: enrolled.length, label: "Students" },
      { value: mySubs.length, label: "Submitted" },
      { value: mySubs.filter(hasGrade).length, label: "Marked by teacher", tone: "green" },
      { value: mySubs.filter((x) => !hasGrade(x)).length, label: "Waiting for marking", tone: "amber" },
      { value: Math.max(0, enrolled.length - mySubs.length), label: "Not submitted" },
    ])}
    <div class="table-wrap"><table class="ws-table"><thead><tr><th>Roll No</th><th>Name</th><th>Submitted</th><th>File</th><th>AI provisional</th><th>AI-content</th><th>Final mark</th><th>Teacher feedback</th></tr></thead><tbody>
    ${rows.map(({ e, s }) => `<tr>
      <td>${escapeHtml(e.rollNo || "")}</td>
      <td>${escapeHtml(e.studentName || "")}</td>
      <td>${s ? fmtDate(s.submittedAt) : "<span class='meta'>Not submitted</span>"}</td>
      <td>${s && (s.fileId || s.fileUrl) ? `<a href="${escapeHtml(fileHref({ fileId: s.fileId, url: s.fileUrl, name: s.fileName }))}" target="_blank" rel="noopener">${escapeHtml(s.fileName || "Open")}</a>` : ""}</td>
      <td>${s && s.aiMarks != null ? `${escapeHtml(String(s.aiMarks))}/${escapeHtml(String(s.aiTotalMarks || total))}` : ""}</td>
      <td>${s && s.aiWritingPercent != null ? `${Math.round(Number(s.aiWritingPercent))}%` : ""}</td>
      <td>${s && hasGrade(s) ? `<strong>${escapeHtml(String(s.grade))}/${escapeHtml(String(total))}</strong>` : (s ? "<span class='meta'>Not marked</span>" : "")}</td>
      <td>${s?.feedback ? escapeHtml(s.feedback) : ""}</td>
    </tr>`).join("")}
    </tbody></table></div>`;
}

function quizzesHtml() {
  const keyOf = new Map(list("quizKeys").map((k) => [k.id, k]));
  const published = list("quizzes").map((q) => ({ ...withAnswers(q, keyOf.get(q.id)), kind: "published" }));
  const pubNums = new Set(published.map((q) => Number(q.quizNumber)));
  const drafts = list("quizDrafts").map((q) => ({ ...q, kind: "draft" }));
  // A draft for a quiz that is already live is "unpublished changes"; keep both visible.
  const all = [...published, ...drafts].sort((a, b) => Number(a.quizNumber || 0) - Number(b.quizNumber || 0) || (a.kind === "published" ? -1 : 1));
  if (!all.length) return "<p class='ws-empty'>No quizzes yet.</p>";
  if (!all.some((q) => q.id === view.quizId)) view.quizId = all[0].id;
  const attempts = list("quizAttempts");
  const items = all.map((q) => {
    const live = q.kind === "published" && q.status === "published";
    const badge = q.kind === "draft" ? (pubNums.has(Number(q.quizNumber)) ? "Draft changes" : "Draft") : (live ? ({ live: "Live", over: "Time over" }[quizPhase(q)] || "Published") : (q.status || "Stopped"));
    const n = attempts.filter((a) => a.quizId === q.id).length;
    return { id: q.id, name: `Quiz ${q.quizNumber ?? "?"}`, meta: q.kind === "published" ? `${n} attempt(s)` : (q.scheduledDate ? `Planned ${q.scheduledDate}` : "Not published"), badge, tone: live && quizPhase(q) !== "over" ? "green" : "slate" };
  });
  const q = all.find((x) => x.id === view.quizId);
  const questions = q.questions || [];
  const marks = questions.reduce((s, x) => s + (x.type === "theory" ? Number(x.maxMarks || 0) : 1), 0);
  const qAttempts = attempts.filter((a) => a.quizId === q.id).sort((a, b) => String(a.studentRollNo).localeCompare(String(b.studentRollNo)));
  const scoreOf = (a) => Number(a.finalScore ?? a.score ?? attemptTotals(q, a).final);
  const letters = ["A", "B", "C", "D"];
  return `${menu("Quiz", items, view.quizId, "tc-quiz")}
    <div class="ws-detail-head"><div>
      <h3>${escapeHtml(q.title || `Quiz ${q.quizNumber}`)}</h3>
      <p class="meta">${q.kind === "draft" ? "Draft (students cannot see it)" : "Published"} · ${questions.length} questions · ${marks} marks · ${escapeHtml(String(q.durationMin || "-"))} min${questionTimesText(q) ? ` (${escapeHtml(questionTimesText(q))})` : ""}${q.scheduledDate ? ` · Date ${escapeHtml(q.scheduledDate)}` : ""} · Anti-cheat ${q.antiCheatEnabled === false ? "off" : "on"}</p>
    </div></div>
    ${q.kind === "published" ? `
      ${tiles([
        { value: qAttempts.length, label: "Attempts" },
        { value: qAttempts.length ? (qAttempts.reduce((s, a) => s + scoreOf(a), 0) / qAttempts.length).toFixed(1) : "-", label: "Average score" },
        { value: qAttempts.filter((a) => a.theoryPending).length, label: "Theory to mark", tone: "amber" },
        { value: qAttempts.filter((a) => a.antiCheatTriggered).length, label: "Anti-cheat flags", tone: "red" },
      ])}
      <div class="table-wrap"><table class="ws-table"><thead><tr><th>Roll No</th><th>Name</th><th>Submitted</th><th>Score</th><th>Anti-cheat</th></tr></thead><tbody>
        ${qAttempts.map((a) => `<tr><td>${escapeHtml(a.studentRollNo || "")}</td><td>${escapeHtml(a.studentName || "")}</td><td>${fmtDate(a.submittedAt)}</td>
          <td><strong>${escapeHtml(String(scoreOf(a)))}/${escapeHtml(String(a.totalPossible || marks))}</strong>${a.theoryPending ? " <span class='meta'>(theory pending)</span>" : ""}</td>
          <td>${a.antiCheatTriggered ? `${escapeHtml(String(a.antiCheatViolationCount || 0))} warning(s)${a.locked ? ", locked" : ""}` : "OK"}</td></tr>`).join("") || "<tr><td colspan='5'>No attempts yet.</td></tr>"}
      </tbody></table></div>` : ""}
    <details class="ws-section"${q.kind === "draft" ? " open" : ""}><summary class="ws-section-title">Questions and answer key</summary>
      <ol class="tc-questions">${questions.map((x) => `<li>
        <div class="tc-prompt">${x.promptHtml || escapeHtml(x.text || "")}</div>
        ${x.type === "theory"
          ? `<p class="meta">Theory · ${escapeHtml(String(x.maxMarks || ""))} marks${x.theoryAnswer ? ` · Model answer: ${escapeHtml(x.theoryAnswer)}` : ""}</p>`
          : `<ul class="tc-options">${(x.options || []).map((o, i) => `<li class="${Number(x.correctIndex) === i + 1 ? "is-correct" : ""}"><b>${letters[i]}.</b> ${escapeHtml(o)}${Number(x.correctIndex) === i + 1 ? " ✓" : ""}</li>`).join("")}</ul>`}
      </li>`).join("")}</ol>
    </details>`;
}

let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  qs("#teacherContentRoot")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    if (btn.dataset.tcTeacher !== undefined) {
      view.teacherId = btn.dataset.tcTeacher;
      selectClass(classesOf(view.teacherId)[0]?.id || "");
    } else if (btn.dataset.tcClass !== undefined) {
      selectClass(btn.dataset.tcClass);
    } else if (btn.dataset.tcSection) {
      view.section = btn.dataset.tcSection;
      render();
    } else if (btn.dataset.tcAssignment !== undefined) {
      view.assignmentId = btn.dataset.tcAssignment;
      render();
    } else if (btn.dataset.tcQuiz !== undefined) {
      view.quizId = btn.dataset.tcQuiz;
      render();
    }
  });
}
