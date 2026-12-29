// Marks quiz attempts on the server, so the correct answers never reach a student's browser.
//
// POST /api/quiz-mark   Authorization: Bearer <Firebase ID token>
//   { "attemptId": "..." }  a student asks for the marks of their own submitted attempt
//   { "quizId": "..." }     housekeeping for one quiz:
//                             - a quiz saved the old way (answers inside the quiz) gets its answers moved to
//                               quizKeys/{quizId} (from LOCK_OLD_QUIZZES_FROM on). Any signed-in user may trigger
//                               this: it only locks answers away.
//                             - for the teacher of the quiz (or the admin): marks every attempt that is not marked
//                               yet, and marks again after the teacher corrected the answer key.
//
// Result on the attempt: marking = { correct, wrong, skipped, mcqTotal, theoryTotal, at }. firestore.rules does
// not let a student write it. An attempt above the allowed number is never marked: otherwise someone could save
// many attempts through the API and read the answer key from their marks.

import { HttpError, fsGet, fsQuery, fsCommit, readBody } from "./_mcp-lib.js";
import { callerUid, serverToken } from "./_admin.js";
import { carriesAnswers, splitAnswers, withAnswers, countAnswers, sameMarking, LOCK_OLD_QUIZZES_FROM } from "../js/quiz-key.js";

export const config = { maxDuration: 60 };

const ID_RE = /^[A-Za-z0-9_-]{1,400}$/;
const ALL = { limit: 5000 };
const mayLock = () => Date.now() >= Number(process.env.LOCK_OLD_QUIZZES_FROM || LOCK_OLD_QUIZZES_FROM);
const time = (t) => new Date(t || 0).getTime() || 0;

/** The attempts that count: per student the first ones, up to the limit. Attempts the teacher cleared do not use it up. */
export function countedAttempts(quiz, attempts) {
  const limit = Math.max(1, Number(quiz.attemptLimit) || 1);
  const used = new Map();
  return [...attempts].sort((a, b) => time(a.createTime) - time(b.createTime)).filter((a) => {
    const n = used.get(a.studentKey) || 0;
    if (a.unlockedAt) return n < limit;
    used.set(a.studentKey, n + 1);
    return n < limit;
  });
}

/** Fields to save on an attempt, or null when it is already right. */
export function markingFields(quiz, attempt, sealedAt, now = new Date()) {
  const counts = countAnswers(quiz.questions, attempt.answers);
  if (sameMarking(attempt.marking, counts)) return null;
  const saved = attempt.mcqScore ?? attempt.score;
  // The marks saved by the page of an older version stay as they are, except when that page did not have the
  // answers any more (it saved 0), or when they were ours and the teacher has corrected the key.
  const ours = saved === undefined || saved === null
    || (attempt.marking ? Number(saved) === Number(attempt.marking.correct) : !!sealedAt && time(attempt.createTime) > time(sealedAt));
  return {
    marking: { ...counts, at: now },
    ...(ours ? { score: counts.correct, mcqScore: counts.correct, finalScore: counts.correct + Number(attempt.theoryScore || 0) } : {}),
  };
}

const commitMarks = async (token, rows) => {
  for (let i = 0; i < rows.length; i += 200) {
    await fsCommit(token, rows.slice(i, i + 200).map(({ attempt, fields }) => ({ path: `quizAttempts/${attempt.id}`, update: fields, ifUpdateTime: attempt.updateTime })));
  }
};

async function loadQuiz(token, quizId) {
  const [quiz, key] = await Promise.all([fsGet(token, `quizzes/${quizId}`), fsGet(token, `quizKeys/${quizId}`)]);
  return { quiz, key };
}

/** Moves the answers out of an old-style quiz. The marks come first, so no result is without marks in between. */
async function seal(token, quiz, key, now) {
  const attempts = await fsQuery(token, "quizAttempts", [["quizId", quiz.id]], ALL);
  const rows = countedAttempts(quiz, attempts).map((attempt) => ({ attempt, fields: markingFields(quiz, attempt, null, now) })).filter((r) => r.fields);
  await commitMarks(token, rows);
  const { questions, answers } = splitAnswers(quiz.questions);
  await fsCommit(token, [
    { path: `quizKeys/${quiz.id}`, set: { teacherId: quiz.teacherId, classId: quiz.classId || "", answers, sealedAt: key?.sealedAt ? new Date(key.sealedAt) : now, updatedAt: now } },
    { path: `quizzes/${quiz.id}`, update: { questions }, ifUpdateTime: quiz.updateTime }, // refused if the teacher saved the quiz meanwhile
  ]);
  return rows.length;
}

async function markOwnAttempt(token, uid, attemptId) {
  const [account, attempt] = await Promise.all([fsGet(token, `studentAccounts/${uid}`), fsGet(token, `quizAttempts/${attemptId}`)]);
  if (!account?.studentKey) throw new HttpError(403, "Only the student who took the quiz can ask for its marks.");
  if (!attempt || attempt.studentKey !== account.studentKey) throw new HttpError(404, "Attempt not found.");
  if (attempt.marking) return attempt.marking;
  let { quiz, key } = await loadQuiz(token, attempt.quizId);
  if (!quiz) throw new HttpError(404, "Quiz not found.");
  if (carriesAnswers(quiz.questions) && mayLock()) {
    await seal(token, quiz, key, new Date());
    ({ quiz, key } = await loadQuiz(token, attempt.quizId));
  }
  const full = withAnswers(quiz, key);
  if (full.keyMissing) throw new HttpError(409, "This quiz has no answer key yet. Your teacher will mark it.");
  const mine = await fsQuery(token, "quizAttempts", [["quizId", quiz.id], ["studentKey", account.studentKey]], ALL);
  const row = countedAttempts(quiz, mine).find((a) => a.id === attemptId);
  if (!row) throw new HttpError(403, "This attempt is above the number of attempts allowed, so it is not marked.");
  if (row.marking) return row.marking;
  const fields = markingFields(full, row, key?.sealedAt);
  await commitMarks(token, [{ attempt: row, fields }]);
  return fields.marking;
}

async function tidyQuiz(token, uid, quizId) {
  let { quiz, key } = await loadQuiz(token, quizId);
  if (!quiz) throw new HttpError(404, "Quiz not found.");
  const now = new Date();
  let marked = 0; let sealed = false;
  if (carriesAnswers(quiz.questions) && mayLock()) {
    marked += await seal(token, quiz, key, now);
    sealed = true;
    ({ quiz, key } = await loadQuiz(token, quizId));
  }
  const staff = quiz.teacherId === uid || (await fsGet(token, `users/${uid}`))?.role === "admin";
  if (!staff) return { ok: true, sealed };
  const full = withAnswers(quiz, key);
  if (full.keyMissing) throw new HttpError(409, "The answer key of this quiz is missing.");
  const attempts = await fsQuery(token, "quizAttempts", [["quizId", quizId]], ALL);
  const rows = countedAttempts(quiz, attempts).map((attempt) => ({ attempt, fields: markingFields(full, attempt, key?.sealedAt, now) })).filter((r) => r.fields);
  await commitMarks(token, rows);
  return { ok: true, sealed, marked: marked + rows.length };
}

export function createHandler({ whoCalls = callerUid, getToken = serverToken } = {}) {
  return async function handler(req, res) {
    const send = (status, obj) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(obj));
    };
    if (req.method !== "POST") return send(405, { error: "Use POST." });
    try {
      const uid = await whoCalls(req);
      let body;
      try {
        const raw = await readBody(req);
        body = (typeof raw === "string" ? JSON.parse(raw || "{}") : raw) || {};
      } catch {
        throw new HttpError(400, "The request could not be read.");
      }
      const attemptId = String(body.attemptId || ""); const quizId = String(body.quizId || "");
      if (!ID_RE.test(attemptId || quizId)) throw new HttpError(400, "Missing or invalid attemptId / quizId.");
      const token = await getToken();
      for (let left = 4; ; left -= 1) {
        try {
          return send(200, attemptId ? { ok: true, marking: await markOwnAttempt(token, uid, attemptId) } : await tidyQuiz(token, uid, quizId));
        } catch (err) {
          // Somebody saved the same document meanwhile (the teacher, or a second student): read again and retry.
          if (!err.conflict || !left) throw err;
          await new Promise((resolve) => setTimeout(resolve, 150 + Math.random() * 350));
        }
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error("quiz-mark error", err);
      return send(status, { error: status === 500 ? "The marks could not be worked out just now." : err.message });
    }
  };
}

export default createHandler();
