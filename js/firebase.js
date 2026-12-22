import { initializeApp } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-app.js";
import { getAuth, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-auth.js";
import {
  getFirestore,
  initializeFirestore,
  serverTimestamp,
  collection,
  addDoc,
  setDoc,
  getDoc,
  getDocs,
  updateDoc,
  deleteDoc,
  doc,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  writeBatch,
  runTransaction,
  increment,
  onSnapshot,
  documentId,
  connectFirestoreEmulator,
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-firestore.js";
import {
  getStorage,
  ref,
  uploadBytes,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-storage.js";

export const firebaseConfig = {
  apiKey: "AIzaSyD5OUeGjmqJGOv-xW65aPM4YcFDTWgFxcQ",
  authDomain: "quiz-lms-d8f96.firebaseapp.com",
  projectId: "quiz-lms-d8f96",
  storageBucket: "quiz-lms-d8f96.firebasestorage.app",
  messagingSenderId: "821083018581",
  appId: "1:821083018581:web:3fef68439ab5d5805d8bdc",
};

// Developer testing only: on a local machine, with the flag set by hand, use the local
// Firebase emulators instead of the real database. Never active on the live site.
export const usingEmulator = ["localhost", "127.0.0.1"].includes(location.hostname)
  && (() => { try { return localStorage.getItem("lmsEmulator") === "1"; } catch { return false; } })();

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = usingEmulator ? initializeFirestore(app, { experimentalForceLongPolling: true }) : getFirestore(app);
const storage = getStorage(app);
if (usingEmulator) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
}

export {
  app,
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
  deleteDoc,
  doc,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  writeBatch,
  runTransaction,
  increment,
  onSnapshot,
  documentId,
  ref,
  uploadBytes,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
};
