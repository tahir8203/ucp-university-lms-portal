# University LMS Android app

The app is a Capacitor shell around the live portal
(https://ucp-university-lms-portal.vercel.app). It uses the same pages and the
same Firebase project (quiz-lms-d8f96), so everything is shared with the web portal
in real time:

- Admin, teacher and student logins all work in the app.
- Dashboards listen to Firestore (`js/live.js`): a submission, a mark, a published
  quiz or a new student made on any device appears on the others within seconds
  (look for the green **Live** badge in the top bar).
- Web changes pushed to `main` reach the app at once; no new APK is needed.
- Files open through Android's share sheet (open in a PDF/Word app, save to Files).
- Without internet the app shows a "No internet connection" screen with Try again.

## Getting the APK

GitHub Actions builds it (`.github/workflows/android-apk.yml`) whenever the app
shell changes (`capacitor.config.json`, `mobile/`, `package.json`), or on demand:

```bash
gh workflow run android-apk.yml
gh run download --name University-LMS-APK
```

The APK is debug-signed with a key kept in the Actions cache, so new builds install
as updates. For Play Store release, create an upload key and add a signed release step.

## Files

- `capacitor.config.json` – app id `com.university.lms`, loads the live portal
- `mobile/www/` – offline screen (`error.html`) bundled in the app
- `mobile/resources/` – icon and splash source images

## Build locally (optional)

Needs Node 22, JDK 21 and the Android SDK.

```bash
npm ci
npx cap add android
npx @capacitor/assets generate --android --assetPath mobile/resources
npx cap sync android
cd android && ./gradlew assembleDebug
```
