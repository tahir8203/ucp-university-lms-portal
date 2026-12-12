# University LMS (Vanilla JS + Firebase Spark)

Fully working LMS using:
- HTML
- CSS
- Vanilla JavaScript (ES modules)
- Firebase Authentication (Admin/Teacher/Student)
- Firestore
- Firebase Storage

No backend server and no frameworks.

## Project Structure

```text
.
|-- index.html
|-- admin.html
|-- teacher.html
|-- student.html
|-- certificate.html
|-- file.html
|-- css/
|   `-- styles.css
|-- js/
|   |-- firebase.js
|   |-- auth.js
|   |-- constants.js
|   |-- utils.js
|   |-- index.js
|   |-- admin.js
|   |-- teacher.js
|   |-- student.js
|   |-- certificate.js
|   |-- fileStore.js
|   `-- file-viewer.js
|-- firestore.rules
|-- storage.rules
`-- README.md
```

## Real-time sync, admin content view and Android app (Dec 2026)

- `js/live.js` keeps the admin, teacher and student dashboards in sync with Firestore:
  changes made on any device (portal or app) redraw the open page within seconds.
  Redraws wait while a student is taking a quiz, while a teacher has unsaved quiz edits,
  or while someone is typing.
- Admin panel → **Teacher Content** (`js/admin-content.js`): read-only, live view of every
  teacher's classes, students, lectures, helping material, assignments (submissions, AI
  provisional marks, AI-content estimate, final marks) and quizzes (questions, answer key,
  attempts). Admins already have read access to everything in `firestore.rules`.
- Android app: see `APK_BUILD_GUIDE.md`.

## Firebase Setup

1. Create Firebase project resources (Auth, Firestore, Storage, Hosting).
2. Enable Authentication method: `Email/Password`.
3. Deploy rules:
   - Firestore: use `firestore.rules`
   - Storage: use `storage.rules`
4. Host the app (Firebase Hosting recommended).  
   Do not run from `file://`; use hosting URL.

## Student Login Security (Nov 2026 update)

Students now sign in with Firebase Authentication instead of a password hash stored in a public Firestore collection.

- Each student gets a Firebase Auth login with a generated email: `<roll-number>@students.quiz-lms-d8f96.firebaseapp.com`. Students still log in from the portal by picking their name and entering their password.
- `studentAccounts/{uid}` links a login to the student (roll number, name, `studentKey`). Only the student and staff can read it.
- `studentSecrets/{studentId}` keeps the current password so teachers and admins can show or reset it. Only staff can read it.
- The old `studentAuth` collection is admin-only. Its plain-text passwords are deleted by the migration below.

### Rollout steps (in this order)

1. Deploy the rules: `firebase deploy --only firestore:rules,storage --project quiz-lms-d8f96`
2. Deploy the website (push to GitHub so Vercel rebuilds).
3. Sign in as **admin**, open **Student Login Accounts**, and click **Migrate student logins**. Students keep their current passwords. If Firebase reports a rate limit, wait about an hour and click it again; it continues where it stopped.
4. Check that `studentAuth` is empty in the Firebase console.

Students can't sign in between step 1 and the end of step 3, so do all three together.

## Seed Data (Required)

Create admin/teacher auth users in Firebase Authentication first.

Then create corresponding Firestore documents:

Collection: `users/{uid}`

```json
{
  "role": "admin",
  "name": "Main Admin",
  "email": "admin@university.edu"
}
```

```json
{
  "role": "teacher",
  "name": "Teacher One",
  "email": "teacher@university.edu"
}
```

Students are created by CSV upload in teacher dashboard.

## CSV Enrollment Format

Header must include roll and name fields. Example:

```csv
rollNo,name
FA24-001,Ali Khan
FA24-002,Sara Ahmed
```

Supported roll header names: `rollNo`, `roll_no`, `roll`, `roll number`.

## Authentication and Role Flow

- Admin/Teacher:
  - Login on `index.html` using Firebase Email/Password
  - Role loaded from `users/{uid}`
  - New teachers can submit request from login screen; admin approves from admin panel
  - Redirect:
    - `admin` -> `admin.html`
    - `teacher` -> `teacher.html`
- Student:
  - Login with `Roll No + Name` (no Firebase Auth)
  - Matched in `students` collection
  - Session stored in `sessionStorage`
  - Redirect to `student.html`

## Firestore Schema

### `users/{uid}`
- role: `"admin" | "teacher"`
- name, email

### `students/{studentId}`
- rollNo, name, nameLower

### `classes/{classId}`
- teacherId, teacherName, name, semester, createdAt

### `enrollments/{classId_studentId}`
- classId, teacherId, studentId, rollNo, studentName, createdAt

### `lectures/{lectureId}`
- teacherId, classId, title, date, videoLink
- files: array of `{name, url?, path?, fileId?, type, size}`

### `helpingMaterials/{materialId}`
- teacherId, classId, title
- category, description, link (all optional)
- files: array of `{name, url?, path?, fileId?, type, size}`
- createdAt, updatedAt
- Any file type is accepted, maximum 15MB per file

### `quizzes/{quizId}`
- teacherId, classId, quizNumber (1-4), title, durationMin
- status: `draft | published`
- questions: `[{text, options[4], correctIndex}]` (`correctIndex` uses 1-4)

### `quizAttempts/{quizId_studentKey}`
- quizId, classId, teacherId
- studentKey, studentName, studentRollNo
- answers[], score, total, submittedAt

### `quizAnalytics/{quizId}`
- quizId, classId, teacherId
- attempts, totalScore, totalQuestions
- questionStats: `[{correct, total}]`

### `assignments/{assignmentId}`
- teacherId, classId, assignmentNumber (1-4), title, description (tasks + deliverables), totalMarks, deadline, createdAt

### `assignmentSubmissions/{assignmentId_studentKey}`
- assignmentId, classId, teacherId
- studentKey, studentName, studentRollNo
- fileName, fileUrl?, filePath?, fileId?
- status, submittedAt
- optional review fields: grade, feedback, reviewedAt (the final mark; only written when the teacher clicks Return)

### `assignmentAiReviews/{submissionId}` (teacher-only)
- teacherId, submissionId, assignmentId, classId, studentKey
- aiSuggestedMarks, aiTotalMarks, aiFeedback, aiTaskNotes[{task, status, note}], aiConcerns, aiWritingPercent, aiWritingSignals, aiModel, aiFileName, aiGeneratedAt
- aiWritingPercent is Claude's estimate (0-100) of how much of the work looks AI-generated: an indicator, not proof. The percentage is also copied to the submission so the student sees it; the signals text stays teacher-only
- written by `api/grade.js`; students cannot read this collection

### `filePayloads/{fileId}`
- fileId, name, type, size, chunkCount, context, createdAt
- `context.module` is `"lecture"` or `"helpingMaterial"` for teacher uploads
- subcollection `chunks/{chunkId}`: `{idx, data}` (Data URL chunks)

### `discussionThreads/{threadId}`
- classId, title, body
- createdByRole, createdByName
- optional teacherId/studentKey
- isAnnouncement, createdAt

### `discussionReplies/{replyId}`
- threadId, classId, body
- createdByRole, createdByName
- optional studentKey
- createdAt

### `evaluations/{classId_studentKey}`
- classId, teacherId
- anonymous
- studentKey/studentName (null when anonymous)
- questionScores map
- submittedAt

### `evaluationStats/{classId}`
- classId, teacherId
- count
- questionTotals map
- updatedAt

### `studentProgress/{classId_studentKey}`
- classId, studentKey, studentName
- points, quizCount, assignmentCount
- badges[]
- updatedAt

### `certificates/{classId_studentKey}`
- classId, className
- studentKey, studentName, studentRollNo
- issuedAt

## AI Marking (Vercel function)

`api/grade.js` suggests a mark and feedback for one assignment submission using Claude (`claude-opus-5-5`).

- Set `ANTHROPIC_API_KEY` in Vercel: Project → Settings → Environment Variables (Production), then redeploy.
- The browser sends the teacher's Firebase ID token; the function verifies it, checks the caller is the teacher who owns the assignment, and reads/writes Firestore through the REST API as that teacher (rules still apply, no service account needed).
- Supported uploads: PDF (sent as a document), images, .docx (text extracted), code/text files, and ZIPs of those (build folders skipped).
- The suggestion goes to `assignmentAiReviews`; the student sees nothing until the teacher edits/accepts it and clicks **Return to student**.

## Module Coverage

- Admin panel:
  - View teachers, classes, lectures, summaries, evaluation data (read-only)
- Teacher:
  - Create classes and semester
  - CSV enrollment
  - Lectures CRUD + file uploads + video link
  - Helping Material CRUD: any file type, up to 15MB per file, per class
  - Quizzes draft autosave/resume, publish, archive, manual start/stop, attempt limits
  - Quiz questions support MCQ + theory, per-question image compression, formatting/code/LaTeX tags, CSV bulk import
  - Assignments 1-4 + review submissions
  - Evaluation aggregated view
  - Forum announcements
- Student:
  - Login roll+name
  - View lectures
  - View / download Helping Material shared by the teacher
  - Attempt published quizzes with timer + forward/back + auto-grade + result view
  - Upload assignments (<=10MB)
  - Forum thread/reply with pagination (20 per page)
  - Teacher evaluation (anonymous or named, once per class)
  - Certificate generation/check
  - Gamification points and badges

## Spark Plan Notes

- No Cloud Functions.
- No realtime listeners (`onSnapshot`) are used.
- Data is fetched using one-time `getDocs/getDoc`.
- Quiz analytics are precomputed at submission time and saved directly.
- If Storage upload is blocked (for example rules not deployed), uploads automatically fall back to chunked Firestore file storage and are downloaded via `file.html`.

## Claude connector (manage the portal from Claude on your phone)

`api/mcp.js` is a remote MCP server; `api/oauth.js` handles sign-in; `vercel.json` routes `/mcp`, `/oauth/*` and `/.well-known/oauth-*` to them.

1. In Claude (web or mobile): **Settings → Connectors → Add custom connector**, URL `https://ucp-university-lms-portal.vercel.app/mcp`.
2. Click **Connect** and sign in with your teacher/admin portal email and password on the portal's own page.
3. Ask Claude things like "make a 20-MCQ quiz from this lecture for Mobile App Development and publish it for 30 minutes" or "show Quiz 1 results for BSCS7 B".

Tools: list classes/students, create/publish/close/archive quizzes and edit their settings, quiz results, create/update assignments, list submissions (with AI marks), grade submissions, add lectures, post announcements.
Claude acts as the signed-in teacher through the Firestore REST API, so the normal security rules apply; changes appear live in the portal and the app.
Tokens are sealed with `MCP_TOKEN_SECRET` (falls back to a key derived from `ANTHROPIC_API_KEY`). Changing your portal password disconnects Claude.
