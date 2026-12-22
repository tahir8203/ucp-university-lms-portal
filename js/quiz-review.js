// Shared quiz result helpers: one place that works out scores and draws the
// question-by-question review used by the teacher, the student and the admin view.
import { escapeHtml } from "./utils.js";

export function mcqKey(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (n >= 1 && n <= 4) return n;
  if (n === 0) return 1;
  return null;
}

export function plainText(html) {
  return String(html || "")
    .replace(/<(br|\/p|\/div|\/li)\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatDuration(totalSeconds) {
  const s = Math.round(Number(totalSeconds));
  if (!Number.isFinite(s) || s < 0) return "";
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return m ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

const REASONS = {
  manual: "Submitted by student",
  timer: "Time ran out (auto-submitted)",
  question_timer: "Question time ran out (auto-submitted)",
  anti_cheat: "Stopped by anti-cheat (auto-submitted)",
  resume_expired: "Time ran out while away (auto-submitted)",
};

export function submitReasonLabel(reason) {
  return REASONS[reason] || "";
}

const letter = (i) => String.fromCharCode(65 + i);

/** Marks and counts for one attempt, worked out from the quiz questions and the stored answers. */
export function attemptTotals(quiz, attempt) {
  const questions = quiz?.questions || [];
  const answers = attempt?.answers || [];
  let correct = 0; let wrong = 0; let skipped = 0; let mcqTotal = 0; let theoryTotal = 0; let theoryAnswered = 0;
  questions.forEach((q, i) => {
    if (q.type === "theory") {
      theoryTotal += Number(q.maxMarks || 5);
      if (String(answers[i] ?? "").trim()) theoryAnswered += 1;
      return;
    }
    mcqTotal += 1;
    const chosen = mcqKey(answers[i]);
    if (chosen === null) skipped += 1;
    else if (chosen === mcqKey(q.correctIndex)) correct += 1;
    else wrong += 1;
  });
  const hasQuestions = questions.length > 0;
  const mcq = hasQuestions ? correct : Number(attempt?.mcqScore ?? attempt?.score ?? 0);
  const theory = Number(attempt?.theoryScore || 0);
  const total = hasQuestions ? mcqTotal + theoryTotal : Number(attempt?.totalPossible || attempt?.totalGradable || 0);
  const final = mcq + theory;
  return {
    mcq, mcqTotal, theory, theoryTotal, final, total, correct, wrong, skipped, theoryAnswered,
    percent: total ? Math.round((final / total) * 1000) / 10 : 0,
  };
}

/** Status shown in tables: what happened to this attempt. */
export function attemptStatus(attempt) {
  if (attempt?.unlockedAt) return { label: "Re-attempt allowed", tone: "blue" };
  if (attempt?.submitReason === "anti_cheat") return { label: "Stopped by anti-cheat", tone: "red" };
  if (attempt?.locked) return { label: "Locked", tone: "red" };
  if (attempt?.theoryPending) return { label: "Theory to mark", tone: "amber" };
  if (attempt?.submitReason === "timer" || attempt?.submitReason === "resume_expired" || attempt?.submitReason === "question_timer") return { label: "Time ran out", tone: "amber" };
  return { label: "Submitted", tone: "green" };
}

/** Per-question figures for a set of attempts (use one attempt per student). */
export function questionStats(quiz, attempts) {
  return (quiz?.questions || []).map((q, i) => {
    if (q.type === "theory") {
      const answered = attempts.filter((a) => String(a.answers?.[i] ?? "").trim()).length;
      return { theory: true, answered, total: attempts.length };
    }
    const counts = [0, 0, 0, 0];
    let correct = 0; let skipped = 0;
    const key = mcqKey(q.correctIndex);
    attempts.forEach((a) => {
      const chosen = mcqKey(a.answers?.[i]);
      if (chosen === null) { skipped += 1; return; }
      counts[chosen - 1] += 1;
      if (chosen === key) correct += 1;
    });
    const total = attempts.length;
    let topWrong = -1;
    counts.forEach((n, idx) => { if (idx + 1 !== key && n > 0 && (topWrong < 0 || n > counts[topWrong])) topWrong = idx; });
    return { theory: false, correct, skipped, wrong: total - correct - skipped, total, counts, correctKey: key, topWrong, percent: total ? Math.round((correct / total) * 100) : 0 };
  });
}

/**
 * Question-by-question review of one attempt.
 * who: "teacher" shows the marks input for short questions and the model answer;
 *      "student" speaks to the student ("Your answer").
 */
export function attemptReviewHtml(quiz, attempt, { who = "teacher" } = {}) {
  const questions = quiz?.questions || [];
  if (!attempt) return "<p class='ws-empty'>No attempt found.</p>";
  if (!questions.length) return "<p class='ws-empty'>The questions of this quiz are no longer available, so the answers cannot be shown.</p>";
  const answers = attempt.answers || [];
  const mine = who === "student" ? "Your answer" : "Student's answer";
  const edited = answers.length !== questions.length
    ? `<p class="ws-note">This quiz was changed after the attempt (${answers.length} answers saved, ${questions.length} questions now). Answers are matched by question position.</p>` : "";
  const items = questions.map((q, i) => {
    const prompt = escapeHtml(plainText(q.promptHtml || q.text || "")) || "<em>No question text</em>";
    const image = q.imageDataUrl ? `<img class="rv-image" src="${escapeHtml(q.imageDataUrl)}" alt="Question image" loading="lazy" />` : "";
    if (q.type === "theory") {
      const max = Number(q.maxMarks || 5);
      const answer = String(answers[i] ?? "").trim();
      const given = attempt.theoryMarks && attempt.theoryMarks[i] != null ? Number(attempt.theoryMarks[i]) : null;
      const badge = given === null
        ? `<span class="status-badge tone-amber">To mark · ${max}</span>`
        : `<span class="status-badge tone-${given >= max / 2 ? "green" : "red"}">${given} / ${max}</span>`;
      const marking = who === "teacher"
        ? `${q.theoryAnswer ? `<p class="rv-model"><span>Model answer</span>${escapeHtml(q.theoryAnswer)}</p>` : ""}
           <label class="rv-mark">Marks (max ${max})
             <input data-review-attempt="${escapeHtml(attempt.id)}" data-qi="${i}" data-max="${max}" type="number" min="0" max="${max}" step="0.5" value="${given === null ? "" : given}" />
           </label>`
        : "";
      return `<li class="rv-q is-theory">
        <div class="rv-q-head"><span class="rv-q-no">Q${i + 1}</span><div class="rv-q-text">${prompt}${image}</div>${badge}</div>
        <div class="rv-answer ${answer ? "" : "is-empty"}"><span>${mine}</span>${answer ? escapeHtml(answer).replace(/\n/g, "<br>") : "Not answered"}</div>
        ${marking}
      </li>`;
    }
    const chosen = mcqKey(answers[i]);
    const key = mcqKey(q.correctIndex);
    const state = chosen === null ? "skipped" : chosen === key ? "correct" : "wrong";
    const badge = state === "correct" ? `<span class="status-badge tone-green">Correct · 1/1</span>`
      : state === "wrong" ? `<span class="status-badge tone-red">Wrong · 0/1</span>`
      : `<span class="status-badge tone-slate">Not answered · 0/1</span>`;
    const options = (q.options || []).map((opt, idx) => {
      const isKey = idx + 1 === key;
      const isChosen = idx + 1 === chosen;
      const tags = `${isChosen ? `<span class="rv-tag ${isKey ? "ok" : "bad"}">${mine}</span>` : ""}${isKey ? `<span class="rv-tag ok">Correct answer</span>` : ""}`;
      return `<li class="rv-opt${isKey ? " is-key" : ""}${isChosen ? " is-chosen" : ""}${isChosen && !isKey ? " is-wrong" : ""}">
        <span class="rv-letter">${letter(idx)}</span><span class="rv-opt-text">${escapeHtml(opt)}</span>${tags}
      </li>`;
    }).join("");
    return `<li class="rv-q is-${state}">
      <div class="rv-q-head"><span class="rv-q-no">Q${i + 1}</span><div class="rv-q-text">${prompt}${image}</div>${badge}</div>
      <ul class="rv-options">${options}</ul>
    </li>`;
  }).join("");
  return `${edited}<ol class="rv-list">${items}</ol>`;
}

/**
 * An attempt that got the last warning but was not stopped. Before the fix of 22 Dec 2026 this
 * could happen when the automatic submit failed (no internet at that moment) or after a reload.
 */
export function overLimitNote(attempt) {
  const warnings = Number(attempt?.antiCheatViolationCount ?? attempt?.focusLossCount ?? 0);
  if (!warnings || attempt?.submitReason === "anti_cheat") return "";
  const limit = Number(attempt?.antiCheatLimit || 3);
  return warnings >= limit ? `Reached ${warnings} warnings but the quiz was not stopped` : "";
}

/** Small row of figures above a review: score, right / wrong / skipped, time, warnings. */
const questionsOf = (quiz) => (quiz?.questions || []).length > 0;

export function attemptSummaryHtml(quiz, attempt, { who = "student" } = {}) {
  const t = attemptTotals(quiz, attempt);
  const time = formatDuration(attempt?.durationSec);
  const warnings = Number(attempt?.antiCheatViolationCount ?? attempt?.focusLossCount ?? 0);
  const limit = Number(attempt?.antiCheatLimit || 0);
  const away = formatDuration(attempt?.timeAwaySec);
  const reason = submitReasonLabel(attempt?.submitReason);
  const chips = [
    `<span class="rv-chip strong">${t.final} / ${t.total} · ${t.percent}%</span>`,
    `<span class="rv-chip ok"><i class="bi bi-check-circle" aria-hidden="true"></i> ${t.correct} correct</span>`,
    `<span class="rv-chip bad"><i class="bi bi-x-circle" aria-hidden="true"></i> ${t.wrong} wrong</span>`,
    `<span class="rv-chip"><i class="bi bi-dash-circle" aria-hidden="true"></i> ${t.skipped} not answered</span>`,
    t.theoryTotal ? `<span class="rv-chip">Short questions: ${attempt?.theoryPending ? "to be marked" : `${t.theory} / ${t.theoryTotal}`}</span>` : "",
    `<span class="rv-chip"><i class="bi bi-stopwatch" aria-hidden="true"></i> ${time ? `Time taken ${time}` : "Time taken not recorded"}</span>`,
    // Warnings are shown whenever there are any, also on an attempt saved as "anti-cheat off".
    attempt?.antiCheatEnabled === false && !warnings ? `<span class="rv-chip">Anti-cheat off</span>`
      : `<span class="rv-chip ${warnings ? "warn" : ""}"><i class="bi bi-shield-exclamation" aria-hidden="true"></i> ${warnings}${limit ? ` of ${limit}` : ""} anti-cheat warning${warnings === 1 && !limit ? "" : "s"}</span>`,
    Number(attempt?.timeAwaySec) > 0 ? `<span class="rv-chip warn"><i class="bi bi-box-arrow-up-right" aria-hidden="true"></i> Away from the quiz screen ${away}</span>` : "",
    who === "teacher" && overLimitNote(attempt) ? `<span class="rv-chip bad">${escapeHtml(overLimitNote(attempt))}</span>` : "",
    reason ? `<span class="rv-chip">${escapeHtml(reason)}</span>` : "",
    // Marks saved at submit time can differ from the answers (older attempts counted a blank question as option A).
    attempt && questionsOf(quiz) && Number(attempt.mcqScore ?? attempt.score ?? t.mcq) !== t.mcq ? `<span class="rv-chip warn">Saved earlier as ${Number(attempt.mcqScore ?? attempt.score)} MCQ marks; recounted from the answers</span>` : "",
  ].filter(Boolean).join("");
  const log = Array.isArray(attempt?.violationLog) && attempt.violationLog.length
    ? `<details class="rv-log"><summary>Anti-cheat warnings in detail</summary><ul>${attempt.violationLog.map((v) => `<li>${escapeHtml(formatDuration(v.t) || "0s")} into the quiz: ${escapeHtml(v.r || "Warning")}${v.a !== undefined ? ` <span class="meta">(away ${escapeHtml(formatDuration(v.a) || "0s")})</span>` : ""}</li>`).join("")}</ul></details>` : "";
  return `<div class="rv-chips">${chips}</div>${log}`;
}
