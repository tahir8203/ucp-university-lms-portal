// The answer key of a quiz lives apart from the quiz. Every signed-in student can read quizzes/{id},
// so the correct options and model answers are kept in quizKeys/{id}, which only the teacher (and the
// admin) can read. MCQs are marked on the server (api/quiz-mark.js), never in the student's browser.
// No imports and no page access here: this file is used by the pages and by the server functions.

// Quizzes published before the key was split off still hold their answers. They are locked away from this day on,
// so that a page of the old version, which counts the marks itself, is not left open anywhere by then.
export const LOCK_OLD_QUIZZES_FROM = Date.parse("2027-01-01T00:00:00+05:00");

const ANSWER_FIELDS = ["correctIndex", "theoryAnswer"];

export function mcqKey(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (n >= 1 && n <= 4) return n;
  if (n === 0) return 1;
  return null;
}

/** True when the questions still hold their answers (a draft, or a quiz saved before the key was split off). */
export function carriesAnswers(questions) {
  return (questions || []).some((q) => ANSWER_FIELDS.some((f) => q && f in q));
}

/** Questions as the teacher edits them -> the questions students may read + the private answers, in the same order. */
export function splitAnswers(questions) {
  const open = []; const answers = [];
  (questions || []).forEach((q) => {
    const { correctIndex, theoryAnswer, ...rest } = q;
    open.push(rest);
    answers.push(q.type === "theory" ? { theoryAnswer: String(theoryAnswer || "") } : { correctIndex: mcqKey(correctIndex) });
  });
  return { questions: open, answers };
}

/** Quiz + its quizKeys document -> the full quiz for the teacher. `keyMissing` when the key does not fit or is not there. */
export function withAnswers(quiz, key) {
  const questions = quiz?.questions || [];
  if (!questions.length || carriesAnswers(questions)) return quiz;
  const answers = key?.answers;
  if (!Array.isArray(answers) || answers.length !== questions.length) return { ...quiz, keyMissing: true };
  return { ...quiz, questions: questions.map((q, i) => ({ ...q, ...answers[i] })) };
}

/** Right, wrong and skipped MCQs of one attempt. Needs the full quiz (withAnswers). */
export function countAnswers(questions, answers) {
  const c = { correct: 0, wrong: 0, skipped: 0, mcqTotal: 0, theoryTotal: 0 };
  (questions || []).forEach((q, i) => {
    if (q.type === "theory") { c.theoryTotal += Number(q.maxMarks || 5); return; }
    c.mcqTotal += 1;
    const chosen = mcqKey(answers?.[i]);
    if (chosen === null) c.skipped += 1;
    else if (chosen === mcqKey(q.correctIndex)) c.correct += 1;
    else c.wrong += 1;
  });
  return c;
}

const COUNTS = ["correct", "wrong", "skipped", "mcqTotal", "theoryTotal"];

/** True when the attempt already holds exactly these counts. */
export function sameMarking(marking, counts) {
  return !!marking && COUNTS.every((k) => Number(marking[k]) === counts[k]);
}
