import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-app.js";
import {
  initializeAuth,
  inMemoryPersistence,
  signInWithEmailAndPassword,
  onAuthStateChanged,
  signOut,
  createUserWithEmailAndPassword,
  updatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
  connectAuthEmulator,
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-auth.js";
import {
  auth,
  db,
  firebaseConfig,
  usingEmulator,
  doc,
  getDoc,
  getDocs,
  collection,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
} from "./firebase.js";
import { studentKey } from "./utils.js";

const STUDENT_SESSION_KEY = "lms_student_session";
const PW_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#$%";
// Students sign in with Firebase Auth using a synthetic email derived from their roll number.
// This domain belongs to the Firebase project, so no real mailbox receives anything.
const STUDENT_EMAIL_DOMAIN = `students.${firebaseConfig.projectId}.firebaseapp.com`;

function randomString(length = 16) {
  const arr = new Uint8Array(length);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((v) => PW_CHARS[v % PW_CHARS.length]).join("");
}

export function generateStudentPassword(length = 10) {
  return randomString(Math.max(8, Number(length) || 10));
}

export function studentIdFromRoll(rollNo) {
  return String(rollNo || "").trim().toLowerCase().replaceAll(" ", "_");
}

export function studentEmail(studentId) {
  const id = String(studentId || "").trim().toLowerCase();
  if (!id) throw new Error("Student ID is required.");
  const safe = /^[a-z0-9][a-z0-9._-]*[a-z0-9]$|^[a-z0-9]$/.test(id) && !id.includes("..");
  const local = safe
    ? id
    : `x-${Array.from(new TextEncoder().encode(id)).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  return `${local}@${STUDENT_EMAIL_DOMAIN}`;
}

// A second Firebase app instance lets staff create / update student logins
// without signing the teacher or admin out of the main app.
const provisionerAuths = new Map();
function getProvisionerAuth(slot = 0) {
  if (provisionerAuths.has(slot)) return provisionerAuths.get(slot);
  const name = `student-provisioner-${slot}`;
  const existing = getApps().find((a) => a.name === name);
  const app = existing || initializeApp(firebaseConfig, name);
  const pAuth = initializeAuth(app, { persistence: inMemoryPersistence });
  if (usingEmulator) connectAuthEmulator(pAuth, "http://127.0.0.1:9099", { disableWarnings: true });
  provisionerAuths.set(slot, pAuth);
  return pAuth;
}

/**
 * Create (or update) the Firebase Auth login for a student. Staff only.
 * - New student: creates the account with `password` (or a generated one).
 * - Existing student + `password`: changes the password to `password`.
 * - Existing student, no `password`: keeps the current password.
 * Returns { password, uid, created, changed }.
 */
export async function provisionStudentAccount({
  studentId,
  rollNo,
  name,
  password = "",
  mustChangePassword = true,
  changedByRole = "teacher",
  changedById = "",
}, { slot = 0 } = {}) {
  const id = String(studentId || "").trim();
  const cleanRoll = String(rollNo || "").trim();
  const cleanName = String(name || "").trim();
  if (!id || !cleanRoll || !cleanName) throw new Error("Student ID, roll number and name are required.");
  const requested = String(password || "").trim();
  if (requested && requested.length < 6) throw new Error("Password must be at least 6 characters.");

  const email = studentEmail(id);
  const secretRef = doc(db, "studentSecrets", id);
  const secretSnap = await getDoc(secretRef);
  const knownPassword = secretSnap.exists() ? String(secretSnap.data().password || "") : "";
  const pAuth = getProvisionerAuth(slot);

  let user = null;
  let finalPassword = requested || knownPassword || generateStudentPassword();
  let created = false;
  let changed = false;
  try {
    try {
      const cred = await createUserWithEmailAndPassword(pAuth, email, finalPassword);
      user = cred.user;
      created = true;
      changed = true;
    } catch (err) {
      if (err?.code !== "auth/email-already-in-use") throw err;
      // Sign in with the stored password; if none is stored (e.g. an interrupted migration),
      // the requested password may already be the account's password.
      const candidates = [...new Set([knownPassword, requested].filter(Boolean))];
      let signedInWith = "";
      for (const candidate of candidates) {
        try {
          user = (await signInWithEmailAndPassword(pAuth, email, candidate)).user;
          signedInWith = candidate;
          break;
        } catch (signInErr) {
          if (signInErr?.code === "auth/too-many-requests") throw signInErr;
        }
      }
      if (!user) {
        throw new Error(
          `A login already exists for ${cleanRoll} but its password is unknown. ` +
          "Delete that user in Firebase Console > Authentication, then try again."
        );
      }
      if (requested && requested !== signedInWith) {
        await updatePassword(user, requested);
        changed = true;
      }
      finalPassword = requested || signedInWith;
      if (!knownPassword) changed = true;
    }
  } finally {
    await signOut(pAuth).catch(() => {});
  }

  const accountRef = doc(db, "studentAccounts", user.uid);
  const accountSnap = await getDoc(accountRef);
  const keepMustChange = accountSnap.exists() ? accountSnap.data().mustChangePassword !== false : true;
  await setDoc(accountRef, {
    uid: user.uid,
    studentId: id,
    rollNo: cleanRoll,
    name: cleanName,
    nameLower: cleanName.toLowerCase(),
    studentKey: studentKey(cleanRoll, cleanName),
    email,
    mustChangePassword: changed ? !!mustChangePassword : keepMustChange,
    updatedAt: serverTimestamp(),
    ...(accountSnap.exists() ? {} : { createdAt: serverTimestamp() }),
  }, { merge: true });
  await setDoc(doc(db, "students", id), { authUid: user.uid }, { merge: true });
  if (changed || !secretSnap.exists()) {
    await setDoc(secretRef, {
      studentId: id,
      password: finalPassword,
      lastChangedByRole: changedByRole,
      lastChangedById: changedById || "",
      updatedAt: serverTimestamp(),
    }, { merge: true });
  }
  return { password: finalPassword, uid: user.uid, created, changed };
}

/**
 * One-time move of legacy `studentAuth` records (plain-text passwords) into Firebase Auth.
 * Admin only. Safe to run again: finished students are removed from `studentAuth`.
 */
export async function migrateLegacyStudentAuth({ adminId = "", onProgress = () => {}, concurrency = 8 } = {}) {
  const snap = await getDocs(collection(db, "studentAuth"));
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const result = { total: rows.length, migrated: 0, failed: [], stoppedEarly: false };
  let next = 0;
  let finished = 0;
  // Several students at a time; each worker uses its own provisioner Auth instance.
  const worker = async (slot) => {
    while (!result.stoppedEarly && next < rows.length) {
      const row = rows[next];
      next += 1;
      await migrateOne(row, slot);
      finished += 1;
      onProgress({ index: finished, total: rows.length, studentId: row.studentId || row.id });
    }
  };
  const migrateOne = async (row, slot) => {
    const studentId = row.studentId || row.id;
    try {
      const studentSnap = await getDoc(doc(db, "students", studentId));
      const student = studentSnap.exists() ? studentSnap.data() : {};
      const plain = String(row.passwordPlain || "").trim();
      await provisionStudentAccount({
        studentId,
        rollNo: student.rollNo || row.rollNo,
        name: student.name || row.studentName,
        // Legacy passwords shorter than 6 characters can't be used by Firebase Auth; those get a new one.
        password: plain.length >= 6 ? plain : generateStudentPassword(),
        mustChangePassword: plain.length >= 6 ? row.mustChangePassword !== false : true,
        changedByRole: "migration",
        changedById: adminId,
      }, { slot });
      await deleteDoc(doc(db, "studentAuth", row.id));
      result.migrated += 1;
    } catch (err) {
      result.failed.push({ studentId, error: err?.message || String(err) });
      if (err?.code === "auth/too-many-requests" || /too-many-requests|quota/i.test(String(err?.message))) {
        result.stoppedEarly = true;
      }
    }
  };
  const workers = Math.max(1, Math.min(concurrency, rows.length));
  await Promise.all(Array.from({ length: workers }, (_, slot) => worker(slot)));
  return result;
}

export async function loginStaff(email, password) {
  const cred = await signInWithEmailAndPassword(auth, email, password);
  const profileSnap = await getDoc(doc(db, "users", cred.user.uid));
  if (!profileSnap.exists()) {
    await signOut(auth);
    throw new Error(`Role profile not found. Create Firestore document users/${cred.user.uid} with role admin or teacher.`);
  }
  const profile = profileSnap.data();
  if (!["admin", "teacher"].includes(profile.role)) {
    await signOut(auth);
    if (profile.role === "pending_teacher") {
      throw new Error("Your teacher account is pending admin approval.");
    }
    if (profile.role === "rejected_teacher") {
      throw new Error("Your teacher request was rejected by admin.");
    }
    throw new Error("Only approved admin/teacher accounts can login.");
  }
  return { uid: cred.user.uid, ...profile };
}

export function getCurrentStaff() {
  return new Promise((resolve) => {
    onAuthStateChanged(auth, async (user) => {
      if (!user) return resolve(null);
      const profileSnap = await getDoc(doc(db, "users", user.uid));
      if (!profileSnap.exists()) return resolve(null);
      resolve({ uid: user.uid, ...profileSnap.data() });
    });
  });
}

export async function requireStaffRole(roles) {
  const me = await getCurrentStaff();
  if (!me || !roles.includes(me.role)) {
    window.location.href = "./index.html";
    throw new Error("Not authorized.");
  }
  return me;
}

export async function logoutStaff() {
  await signOut(auth);
}

function sessionFromAccount(uid, account) {
  return {
    uid,
    id: account.studentId,
    rollNo: account.rollNo,
    name: account.name,
    key: account.studentKey || studentKey(account.rollNo, account.name),
    mustChangePassword: account.mustChangePassword !== false,
    loggedAt: Date.now(),
  };
}

export async function loginStudentByRollName(rollNo, name, password) {
  const roll = String(rollNo || "").trim();
  const cleanName = String(name || "").trim();
  const cleanPassword = String(password || "").trim();
  if (!cleanPassword) throw new Error("Password is required.");
  let cred;
  try {
    cred = await signInWithEmailAndPassword(auth, studentEmail(studentIdFromRoll(roll)), cleanPassword);
  } catch (err) {
    if (["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found", "auth/invalid-email"].includes(err?.code)) {
      throw new Error("Invalid student password, or your login is not activated yet. Ask your teacher.");
    }
    throw err;
  }
  const accountSnap = await getDoc(doc(db, "studentAccounts", cred.user.uid));
  if (!accountSnap.exists()) {
    await signOut(auth);
    throw new Error("Student profile not found. Ask your teacher to re-enroll you.");
  }
  const account = accountSnap.data();
  if (cleanName && account.nameLower && account.nameLower !== cleanName.toLowerCase()) {
    await signOut(auth);
    throw new Error("Name and roll number do not match.");
  }
  const session = sessionFromAccount(cred.user.uid, account);
  setStudentSession(session);
  return session;
}

export async function changeStudentPassword(studentId, currentPassword, nextPassword) {
  const user = auth.currentUser;
  if (!user) throw new Error("Session expired. Please sign in again.");
  const next = String(nextPassword || "").trim();
  if (next.length < 6) throw new Error("Password must be at least 6 characters.");
  try {
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, String(currentPassword || "").trim()));
  } catch (err) {
    if (["auth/invalid-credential", "auth/wrong-password"].includes(err?.code)) {
      throw new Error("Current password is incorrect.");
    }
    throw err;
  }
  await updatePassword(user, next);
  // Keep the staff-only copy in sync so teachers/admins can still reset this login later.
  await setDoc(doc(db, "studentSecrets", studentId), {
    password: next,
    lastChangedByRole: "student",
    lastChangedById: studentId,
    updatedAt: serverTimestamp(),
  }, { merge: true });
  await updateDoc(doc(db, "studentAccounts", user.uid), {
    mustChangePassword: false,
    updatedAt: serverTimestamp(),
  });
  const currentSession = getStudentSession();
  if (currentSession?.id === studentId) {
    setStudentSession({ ...currentSession, mustChangePassword: false });
  }
}

export async function createTeacherRequest(name, email, password) {
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  await setDoc(doc(db, "users", cred.user.uid), {
    role: "pending_teacher",
    name: (name || "").trim(),
    email: (email || "").trim(),
    approved: false,
    createdAt: serverTimestamp(),
  });
  await signOut(auth);
}

export function explainAuthError(err) {
  const code = String(err?.code || "");
  if (code === "auth/invalid-credential") {
    return "Invalid email/password or account does not exist. Create the user in Firebase Authentication first.";
  }
  if (code === "auth/invalid-email") {
    return "Email format is invalid.";
  }
  if (code === "auth/user-disabled") {
    return "This account is disabled in Firebase Authentication.";
  }
  if (code === "auth/too-many-requests") {
    return "Too many failed attempts. Please wait and try again.";
  }
  if (code === "auth/network-request-failed") {
    return "Network error. Check internet connection and try again.";
  }
  if (code === "auth/operation-not-allowed") {
    return "Email/Password login is disabled in Firebase Authentication settings.";
  }
  if (code === "auth/unauthorized-domain") {
    return "Current domain is not authorized in Firebase Authentication.";
  }
  if (code === "permission-denied" || code === "auth/insufficient-permission") {
    return "Firestore rules blocked this operation. Re-publish firestore.rules.";
  }
  return err?.message || "Authentication failed.";
}

export function getStudentSession() {
  try {
    const raw = sessionStorage.getItem(STUDENT_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setStudentSession(value) {
  sessionStorage.setItem(STUDENT_SESSION_KEY, JSON.stringify(value));
}

/** Waits for Firebase Auth, then returns the signed-in student's session (or redirects to login). */
export async function requireStudentSession() {
  await auth.authStateReady();
  const user = auth.currentUser;
  let session = getStudentSession();
  if (user && (!session || session.uid !== user.uid)) {
    const accountSnap = await getDoc(doc(db, "studentAccounts", user.uid)).catch(() => null);
    session = accountSnap?.exists() ? sessionFromAccount(user.uid, accountSnap.data()) : null;
    if (session) setStudentSession(session);
  }
  if (!user || !session) {
    sessionStorage.removeItem(STUDENT_SESSION_KEY);
    window.location.href = "./index.html";
    throw new Error("Student session missing");
  }
  return session;
}

export async function logoutStudent() {
  sessionStorage.removeItem(STUDENT_SESSION_KEY);
  await signOut(auth);
}
