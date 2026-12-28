// Quiz time, used by the student page, the teacher portal and the admin view.
//
// One timer for the whole class: it starts when the quiz is published (or attempts are started
// again) and ends after the quiz duration, whether or not a student has opened the quiz.
// Every MCQ also has its own time (60 seconds unless the teacher sets another value).
//
// The time comes from the server, not from the phone: a phone whose clock is wrong, or is
// changed during the quiz, still sees the same end time as everyone else.

export const MCQ_SECONDS = 60;

let anchor = { server: Date.now(), wall: Date.now(), perf: performance.now() };
let trusted = false;      // the anchor came from the server and nothing suspicious happened since
let inflight = null;
let lastTryPerf = -Infinity;

/** Milliseconds now, by the server's clock (by the device clock until the first answer arrives). */
export function serverNow() {
  const perf = performance.now() - anchor.perf;
  const wall = Date.now() - anchor.wall;
  if (wall - perf > 1500) {
    // The device slept (this counter stops then) or its clock was moved forward: ask the server again.
    trusted = false;
    syncServerClock();
    return anchor.server + wall;
  }
  if (perf - wall > 1500) {
    // The device clock was moved back: the counter is right.
    trusted = false;
    syncServerClock();
  }
  return anchor.server + perf;
}

export const clockIsTrusted = () => trusted;

/** Asks the site for the time. Resolves to true when it answered. Never throws. */
export function syncServerClock({ force = false } = {}) {
  if (inflight) return inflight;
  if (!force && performance.now() - lastTryPerf < 5000) return Promise.resolve(trusted);
  lastTryPerf = performance.now();
  inflight = (async () => {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 5000);
    try {
      const sent = performance.now();
      const res = await fetch(`./app-version.json?clock=${Date.now()}`, { method: "HEAD", cache: "no-store", signal: stop.signal });
      const got = performance.now();
      const said = Date.parse(res.headers.get("date") || "");
      if (!Number.isFinite(said)) return false;
      // The header has whole seconds, and the answer was on its way for half of the round trip.
      anchor = { server: said + 500 + (got - sent) / 2, wall: Date.now(), perf: got };
      trusted = true;
      return true;
    } catch {
      return false; // offline: keep counting from the last known time
    } finally {
      clearTimeout(timer);
      inflight = null;
    }
  })();
  return inflight;
}

export function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (Number.isFinite(value.seconds)) return value.seconds * 1000;
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export const quizDurationMs = (quiz) => Math.max(1, Number(quiz?.durationMin || 1)) * 60000;

/** When the quiz ends for the whole class. 0 = no known start (very old quizzes): no shared timer. */
export function quizEndMs(quiz) {
  const start = toMillis(quiz?.startedAt) || toMillis(quiz?.publishedAt);
  return start ? start + quizDurationMs(quiz) : 0;
}

/**
 * When the quiz ends for one student. A student who was given another attempt by the teacher
 * gets the full time from that moment, also when the class has already finished.
 */
export function quizEndMsFor(quiz, attempts = []) {
  const shared = quizEndMs(quiz);
  if (!shared) return 0;
  const again = attempts.reduce((latest, a) => Math.max(latest, toMillis(a.unlockedAt)), 0);
  return again ? Math.max(shared, again + quizDurationMs(quiz)) : shared;
}

/** "live" (students can start), "over" (time finished) or "closed" (not published or stopped). */
export function quizPhase(quiz, now = serverNow()) {
  if (quiz?.status !== "published" || !quiz.acceptingAttempts) return "closed";
  const end = quizEndMs(quiz);
  return end && now >= end ? "over" : "live";
}

/** Seconds one question may stay open. 0 = no limit of its own (short questions, unless the teacher sets one). */
export function questionSeconds(question) {
  const own = Number(question?.questionTimeSec || 0);
  if (own > 0) return Math.max(5, Math.round(own));
  return question?.type === "theory" ? 0 : MCQ_SECONDS;
}

/** 4:05, or 1:02:09 when an hour or more is left. */
export function formatLeft(totalSeconds) {
  const s = Math.max(0, Math.ceil(Number(totalSeconds) || 0));
  const two = (n) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

/** "10:45 am", with the date when it is not today. */
export function formatEnd(ms) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("en-GB", { hour: "numeric", minute: "2-digit", hour12: true });
  return d.toDateString() === new Date(serverNow()).toDateString() ? time
    : `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${time}`;
}
