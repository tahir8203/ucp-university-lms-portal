import { requireStaffRole, logoutStaff, generateStudentPassword, provisionStudentAccount, migrateLegacyStudentAuth } from "./auth.js";
import { qs, fmtDate, escapeHtml } from "./utils.js";
import { initTeacherContent } from "./admin-content.js";
import { watchLive } from "./live.js";
import {
  db,
  collection,
  getDocs,
  query,
  where,
  orderBy,
  limit,
  updateDoc,
  doc,
  auth,
} from "./firebase.js";

const state = {
  me: null,
  teachers: [],
  pendingTeachers: [],
  classes: [],
  studentAccounts: [],
};

async function loadAdmin() {
  const me = await requireStaffRole(["admin"]);
  state.me = me;
  qs("#whoami").textContent = `${me.name} (${me.email})`;
  if (!qs("#logoutBtn").dataset.wired) {
    qs("#logoutBtn").dataset.wired = "1";
    qs("#logoutBtn").addEventListener("click", async () => {
      await logoutStaff();
      window.location.href = "./index.html";
    });
  }

  const [teacherSnap, pendingSnap, classSnap, lectureSnap, evalSnap, evalAuditSnap, enrollSnap, legacyAuthSnap, secretSnap, accountSnap] = await Promise.all([
    getDocs(query(collection(db, "users"), where("role", "==", "teacher"))),
    getDocs(query(collection(db, "users"), where("role", "==", "pending_teacher"))),
    getDocs(collection(db, "classes")),
    getDocs(collection(db, "lectures")),
    getDocs(query(collection(db, "evaluations"), orderBy("submittedAt", "desc"), limit(200))),
    getDocs(collection(db, "evaluationAudits")),
    getDocs(collection(db, "enrollments")),
    getDocs(collection(db, "studentAuth")),
    getDocs(collection(db, "studentSecrets")),
    getDocs(collection(db, "studentAccounts")),
  ]);

  state.teachers = teacherSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  state.pendingTeachers = pendingSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  state.classes = classSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const lectures = lectureSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const evaluations = evalSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const evaluationAudits = evalAuditSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const enrollments = enrollSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const secretByStudentId = new Map(secretSnap.docs.map((d) => [d.id, d.data()]));
  const accountByStudentId = new Map(accountSnap.docs.map((d) => [d.data().studentId, d.data()]));
  renderLegacyMigration(legacyAuthSnap.size);
  const auditByEvaluationId = new Map(evaluationAudits.map((a) => [a.id, a]));
  const classById = new Map(state.classes.map((c) => [c.id, c]));
  const teacherById = new Map(state.teachers.map((t) => [t.id, t]));
  const auditsByClassTeacher = new Map();
  evaluationAudits.forEach((a) => {
    const key = `${a.classId || ""}::${a.teacherId || ""}`;
    if (!auditsByClassTeacher.has(key)) auditsByClassTeacher.set(key, []);
    auditsByClassTeacher.get(key).push(a);
  });
  const usedAuditIds = new Set();

  qs("#teachersCount").textContent = String(state.teachers.length);
  qs("#classesCount").textContent = String(state.classes.length);
  qs("#lecturesCount").textContent = String(lectures.length);

  qs("#teachersTable tbody").innerHTML = state.teachers
    .map((t) => `<tr><td>${escapeHtml(t.name)}</td><td>${escapeHtml(t.email)}</td>
      <td><div class="inline-actions">
        <input type="text" data-staff-pass="${t.id}" placeholder="New password (blank = random)" autocomplete="off" />
        <button type="button" data-staff-pass-btn="${t.id}">Set password</button>
      </div><p class="meta" data-staff-pass-msg="${t.id}"></p></td></tr>`)
    .join("");
  wireStaffPasswordActions();

  qs("#pendingTeachersTable tbody").innerHTML = state.pendingTeachers
    .map((t) => `<tr>
      <td>${escapeHtml(t.name)}</td>
      <td>${escapeHtml(t.email)}</td>
      <td>${fmtDate(t.createdAt)}</td>
      <td>
        <button data-approve-teacher="${t.id}" type="button">Approve</button>
        <button data-reject-teacher="${t.id}" type="button">Reject</button>
      </td>
    </tr>`)
    .join("") || "<tr><td colspan='4'>No pending requests</td></tr>";

  qs("#classesTable tbody").innerHTML = state.classes
    .map((c) => {
      const teacher = state.teachers.find((t) => t.id === c.teacherId);
      return `<tr>
        <td>${escapeHtml(c.name)}</td>
        <td>${escapeHtml(c.semester)}</td>
        <td>${escapeHtml(teacher?.name || c.teacherId)}</td>
        <td>${fmtDate(c.createdAt)}</td>
      </tr>`;
    })
    .join("");

  qs("#lecturesTable tbody").innerHTML = lectures
    .map((l) => {
      const klass = state.classes.find((c) => c.id === l.classId);
      const teacher = state.teachers.find((t) => t.id === l.teacherId);
      return `<tr>
        <td>${escapeHtml(klass?.name || l.classId)}</td>
        <td>${escapeHtml(l.title)}</td>
        <td>${escapeHtml(l.date)}</td>
        <td>${escapeHtml(teacher?.name || l.teacherId)}</td>
      </tr>`;
    })
    .join("");

  qs("#evaluationsTable tbody").innerHTML = evaluations
    .map((ev) => {
      const klass = state.classes.find((c) => c.id === ev.classId);
      const teacher = state.teachers.find((t) => t.id === ev.teacherId);
      const scores = Object.values(ev.questionScores || {});
      const avg = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2) : "0.00";
      let audit = auditByEvaluationId.get(ev.id);
      if (!audit) {
        const key = `${ev.classId || ""}::${ev.teacherId || ""}`;
        const pool = (auditsByClassTeacher.get(key) || []).filter((a) => !usedAuditIds.has(a.id));
        if (pool.length === 1) {
          [audit] = pool;
        } else if (pool.length > 1 && ev.submittedAt?.seconds) {
          audit = pool
            .slice()
            .sort((a, b) => {
              const aSec = Number(a.submittedAt?.seconds || 0);
              const bSec = Number(b.submittedAt?.seconds || 0);
              return Math.abs(aSec - ev.submittedAt.seconds) - Math.abs(bSec - ev.submittedAt.seconds);
            })[0];
        }
      }
      if (audit?.id) usedAuditIds.add(audit.id);
      const studentLabel = audit?.studentName || audit?.studentKey || ev.studentName || ev.studentKey || "Unknown";
      return `<tr>
        <td>${escapeHtml(klass?.name || ev.classId)}</td>
        <td>${escapeHtml(teacher?.name || ev.teacherId)}</td>
        <td>${ev.anonymous ? "Yes" : "No"}</td>
        <td>${escapeHtml(studentLabel)}</td>
        <td>${avg}</td>
        <td>${fmtDate(ev.submittedAt)}</td>
      </tr>`;
    })
    .join("");

  state.studentAccounts = enrollments.map((en) => {
    const klass = classById.get(en.classId);
    const teacher = teacherById.get(en.teacherId);
    const secret = secretByStudentId.get(en.studentId) || null;
    const account = accountByStudentId.get(en.studentId) || null;
    return {
      enrollmentId: en.id,
      studentId: en.studentId,
      classId: en.classId,
      className: en.className || klass?.name || en.classId,
      teacherName: teacher?.name || en.teacherId || "-",
      studentName: en.studentName || account?.name || "-",
      rollNo: en.rollNo || account?.rollNo || "-",
      passwordPlain: account ? (secret?.password || "-") : "Not activated",
      mustChangePassword: account?.mustChangePassword !== false,
    };
  }).sort((a, b) => `${a.className}_${a.studentName}`.localeCompare(`${b.className}_${b.studentName}`));

  qs("#studentAccountsTable tbody").innerHTML = state.studentAccounts
    .map((s) => `<tr>
      <td>${escapeHtml(s.className)}</td>
      <td>${escapeHtml(s.teacherName)}</td>
      <td>${escapeHtml(s.studentName)}</td>
      <td>${escapeHtml(s.rollNo)}</td>
      <td><code>${escapeHtml(s.passwordPlain)}</code></td>
      <td>${s.mustChangePassword ? "Yes" : "No"}</td>
      <td><input data-admin-reset-pass="${s.enrollmentId}" type="text" placeholder="Leave blank for auto password" /></td>
      <td><button data-admin-reset-btn="${s.enrollmentId}" type="button">Reset</button></td>
    </tr>`)
    .join("") || "<tr><td colspan='8'>No student accounts found.</td></tr>";

  initTeacherContent({ teachers: state.teachers, classes: state.classes });
  wireApprovalActions();
  wireStudentResetActions();
}

// Real-time sync for the admin lists: new teachers, approval requests, classes,
// lectures and enrollments appear without reloading.
let liveStarted = false;
function startAdminLive() {
  if (liveStarted) return;
  liveStarted = true;
  watchLive({
    users: collection(db, "users"),
    classes: collection(db, "classes"),
    lectures: collection(db, "lectures"),
    enrollments: collection(db, "enrollments"),
  }, () => loadAdmin());
}

// Admin sets a teacher's sign-in password (server: api/staff-password.js, needs FIREBASE_SERVICE_ACCOUNT on Vercel).
function wireStaffPasswordActions() {
  document.querySelectorAll("[data-staff-pass-btn]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const uid = btn.dataset.staffPassBtn;
      const teacher = state.teachers.find((t) => t.id === uid);
      const input = document.querySelector(`[data-staff-pass="${uid}"]`);
      const msg = document.querySelector(`[data-staff-pass-msg="${uid}"]`);
      const password = String(input?.value || "").trim();
      if (password && password.length < 8) {
        msg.textContent = "Use at least 8 characters, or leave it blank for a random password.";
        return;
      }
      if (!confirm(`Set a new password for ${teacher?.name || "this teacher"}? Their old password stops working.`)) return;
      btn.disabled = true;
      msg.textContent = "Saving...";
      try {
        const res = await fetch("/api/staff-password", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${await auth.currentUser.getIdToken()}` },
          body: JSON.stringify({ uid, password }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || `Failed (${res.status}).`);
        if (input) input.value = "";
        msg.innerHTML = `New password for ${escapeHtml(out.email || teacher?.email || "")}: <strong>${escapeHtml(out.password)}</strong> (copy it now; it is not stored).`;
      } catch (err) {
        msg.textContent = err.message || "Could not set the password.";
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function wireApprovalActions() {
  document.querySelectorAll("[data-approve-teacher]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const uid = btn.dataset.approveTeacher;
      await updateDoc(doc(db, "users", uid), {
        role: "teacher",
        approved: true,
        approvedBy: state.me.uid,
      });
      await loadAdmin();
    });
  });

  document.querySelectorAll("[data-reject-teacher]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const uid = btn.dataset.rejectTeacher;
      await updateDoc(doc(db, "users", uid), {
        role: "rejected_teacher",
        approved: false,
        approvedBy: state.me.uid,
      });
      await loadAdmin();
    });
  });
}

function wireStudentResetActions() {
  document.querySelectorAll("[data-admin-reset-btn]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const enrollmentId = btn.dataset.adminResetBtn;
      const row = state.studentAccounts.find((s) => s.enrollmentId === enrollmentId);
      if (!row) return;
      const input = document.querySelector(`[data-admin-reset-pass="${enrollmentId}"]`);
      const manual = String(input?.value || "").trim();
      const nextPassword = manual || generateStudentPassword();
      if (nextPassword.length < 6) {
        alert("Password must be at least 6 characters.");
        return;
      }
      btn.disabled = true;
      try {
        await provisionStudentAccount({
          studentId: row.studentId,
          rollNo: row.rollNo,
          name: row.studentName,
          password: nextPassword,
          mustChangePassword: true,
          changedByRole: "admin",
          changedById: state.me.uid,
        });
        alert(`Password reset for ${row.studentName}. New password: ${nextPassword}`);
        await loadAdmin();
      } catch (err) {
        alert(`Reset failed: ${err.message || err}`);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderLegacyMigration(count) {
  const panel = qs("#legacyMigrationPanel");
  if (!panel) return;
  panel.classList.toggle("hidden", count === 0);
  qs("#legacyStudentAuthCount").textContent = String(count);
}

let migrationWired = false;
function wireLegacyMigration() {
  const btn = qs("#migrateStudentAuthBtn");
  if (!btn || migrationWired) return;
  migrationWired = true;
  btn.addEventListener("click", async () => {
    const msg = qs("#migrateStudentAuthMsg");
    if (!confirm("Create Firebase Authentication logins for all students and delete the old password records?")) return;
    btn.disabled = true;
    try {
      const result = await migrateLegacyStudentAuth({
        adminId: state.me?.uid || "",
        onProgress: ({ index, total, studentId }) => {
          msg.textContent = `Migrating ${index}/${total}: ${studentId}...`;
        },
      });
      const failedText = result.failed.length
        ? ` ${result.failed.length} failed: ${result.failed.map((f) => `${f.studentId} (${f.error})`).join("; ")}`
        : "";
      const stopText = result.stoppedEarly
        ? " Firebase rate limit reached; wait about an hour and click Migrate again to continue."
        : "";
      msg.textContent = `Migrated ${result.migrated} of ${result.total}.${failedText}${stopText}`;
      await loadAdmin();
    } catch (err) {
      msg.textContent = `Migration failed: ${err.message || err}`;
    } finally {
      btn.disabled = false;
    }
  });
}

wireLegacyMigration();

loadAdmin().then(startAdminLive).catch((err) => {
  alert(err.message);
});
