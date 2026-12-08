// Delegates area: SMS login (Firebase phone auth) gated on the delegates list.
//
// A delegate is a Firestore doc delegates/{phone in E.164, e.g. +972501234567}
// created by an admin. Phone auth proves possession of the number; the rules in
// firestore.rules only let a signed-in phone read its own doc, so "is this
// person on the list" is answered by the database, not by this script.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  RecaptchaVerifier,
  signInWithPhoneNumber,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getFirestore,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { FIREBASE_CONFIG } from "./utils/firebase-config.js";
import { delegateKey, fullName, toE164 } from "./utils/delegate-key.js";

// A named app keeps this session separate from the dashboard's Google login,
// which lives in the default app on the same origin.
const app = initializeApp(FIREBASE_CONFIG, "delegates");
const auth = getAuth(app);
const db = getFirestore(app);
auth.languageCode = "he";

const $ = (id) => document.getElementById(id);
const views = ["dl-loading", "dl-login", "dl-members"];
const showView = (id) => views.forEach((v) => { $(v).hidden = v !== id; });
const setError = (id, msg) => {
  $(id).textContent = msg || "";
  $(id).hidden = !msg;
};

const NOT_LISTED =
  "המספר הזה לא מופיע ברשימת הצירים שלנו. אם זו טעות, כתבו לנו: achshavbaot@gmail.com";

// Shown to everyone whose name + phone is not on the list, whatever the reason
// (unknown person, misspelt name, request already waiting): a more specific
// answer would tell a stranger whether a phone number belongs to a delegate.
const REQUEST_FILED =
  "לא מצאנו אותך ברשימת הצירים. הפרטים הועברו לאישור, ונחזור אליך בוואטסאפ. " +
  "אם את/ה ציר/ה רשום/ה, בדקו שהשם מאוית כמו ברישום ונסו שוב.";
const BLOCKED = "הכניסה שלך לאזור הצירים נחסמה. לבירורים: achshavbaot@gmail.com";

/**
 * Append a row to the activity log shown on the dashboard's delegates tab.
 * Best-effort: logging must never break the login flow.
 * action: request | sms_request | code_verify | login | visit | logout
 */
const logEvent = async (action, success, phone, detail) => {
  try {
    const write = addDoc(collection(db, "delegate_events"), {
      action,
      success,
      phone: phone || "",
      detail: String(detail || "").slice(0, 100),
      ts: serverTimestamp(),
    });
    // Callers await this before signing out; never let a slow write hold the page.
    await Promise.race([write, new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch (err) {
    console.error("activity log failed:", err);
  }
};

// Same endpoint and token as the join form (Cloudflare Worker → Apps Script).
const ALERT_URL = "/api/question";
const ALERT_TOKEN = "NachshavBaot2026";

/**
 * File a request for an admin to approve someone who is not on the list, and
 * email the admins about it. One request per phone: the rules refuse a second
 * one, which is logged and otherwise ignored. Never throws.
 */
const fileRequest = async ({ firstName, lastName, email, phone }) => {
  try {
    await setDoc(doc(db, "delegate_requests", phone), {
      firstName,
      lastName,
      email,
      status: "pending",
      ts: serverTimestamp(),
    });
  } catch (err) {
    const waiting = err?.code === "permission-denied";
    if (!waiting) console.error(err);
    logEvent("request", false, phone, waiting ? "already_waiting" : err?.code);
    return;
  }
  logEvent("request", true, phone, `${firstName} ${lastName}`);
  try {
    await fetch(ALERT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        _token: ALERT_TOKEN,
        website: "",
        formType: "delegate_request",
        firstName,
        lastName,
        phone,
        email,
      }),
    });
  } catch (err) {
    console.error("request alert failed:", err); // the dashboard still lists it
  }
};

const AUTH_ERRORS = {
  "auth/invalid-phone-number": "מספר הטלפון אינו תקין.",
  "auth/too-many-requests": "יותר מדי ניסיונות. נסו שוב מאוחר יותר.",
  "auth/quota-exceeded": "לא ניתן לשלוח SMS כרגע. נסו שוב מאוחר יותר.",
  "auth/invalid-verification-code": "הקוד שגוי. נסו שוב.",
  "auth/code-expired": "תוקף הקוד פג. בקשו קוד חדש.",
  "auth/captcha-check-failed": "אימות reCAPTCHA נכשל. רעננו את הדף ונסו שוב.",
  "auth/invalid-app-credential": "בדיקת האבטחה (reCAPTCHA) נכשלה ולכן לא נשלח SMS. רעננו את הדף ונסו שוב.",
  "auth/operation-not-allowed": "שליחת SMS למספר הזה אינה אפשרית כרגע. כתבו לנו: achshavbaot@gmail.com",
  "auth/network-request-failed": "אין חיבור לרשת. בדקו את החיבור ונסו שוב.",
};
const authMessage = (err) => AUTH_ERRORS[err?.code] || `משהו השתבש (${err?.code || err}). נסו שוב, ואם זה חוזר כתבו לנו: achshavbaot@gmail.com`;

// ── SMS throttle (per browser) ───────────────────────────────────────────────
// Stops double-clicks and impatient re-requests. It lives in this browser's
// localStorage, so it is a courtesy limit, not a defence: anyone who clears
// storage or calls Firebase directly is only held back by Firebase's own
// per-IP / per-number limits (auth/too-many-requests).
const SMS_COOLDOWN_MS = 60 * 1000;
const SMS_DAILY_MAX = 5;
const SMS_LOG_KEY = "dl-sms-requests";

const recentSmsRequests = () => {
  try {
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    return JSON.parse(localStorage.getItem(SMS_LOG_KEY) || "[]").filter((t) => t > dayAgo);
  } catch {
    return [];
  }
};
/** @returns {string} a Hebrew refusal, or "" when an SMS may be requested now */
const smsThrottleMessage = () => {
  const times = recentSmsRequests();
  if (times.length >= SMS_DAILY_MAX) {
    return "ביקשתם יותר מדי קודים היום. נסו שוב מחר, או כתבו לנו: achshavbaot@gmail.com";
  }
  const wait = Math.ceil((Math.max(0, ...times) + SMS_COOLDOWN_MS - Date.now()) / 1000);
  return wait > 0 ? `אפשר לבקש קוד חדש בעוד ${wait} שניות.` : "";
};
const recordSmsRequest = () => {
  try {
    localStorage.setItem(SMS_LOG_KEY, JSON.stringify([...recentSmsRequests(), Date.now()]));
  } catch { /* private mode: no throttle */ }
};

let pendingSignup = null; // form values, written to the delegate doc after the SMS clears
let pendingPhone = null;  // E.164 phone the SMS was sent to
let confirmation = null;  // result of signInWithPhoneNumber
let recaptcha = null;

const showStep = (step) => {
  $("dl-form").hidden = step !== "details";
  $("dl-code-form").hidden = step !== "code";
};

// ── Step 1: details → send SMS ───────────────────────────────────────────────
$("dl-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  setError("dl-error", "");
  setError("dl-info", "");

  const firstName = $("dl-first").value.trim();
  const lastName = $("dl-last").value.trim();
  const email = $("dl-email").value.trim();
  const phone = toE164($("dl-phone").value);
  if (!firstName || !lastName) return setError("dl-error", "נא למלא שם פרטי ושם משפחה.");
  if (!phone) return setError("dl-error", "נא למלא מספר טלפון נייד ישראלי תקין.");
  if (!$("dl-email").checkValidity() || !email) return setError("dl-error", "נא למלא כתובת אימייל תקינה.");
  if (!$("dl-is-delegate").checked) return setError("dl-error", "האזור מיועד לצירי הוועידה בלבד.");
  if (!$("dl-consent").checked) return setError("dl-error", "נדרשת הסכמה לקבלת הודעות.");
  if (!$("dl-ethics").checked) return setError("dl-error", "נדרשת הסכמה לכללי האתיקה.");

  const btn = $("dl-submit");
  btn.disabled = true;
  try {
    // Name + phone must match the list before any SMS is requested. This only
    // saves a pointless SMS; the real gate is the delegates/{phone} read after
    // sign-in, enforced by firestore.rules.
    let listed;
    try {
      const key = await delegateKey(`${firstName} ${lastName}`, phone);
      listed = (await getDoc(doc(db, "delegate_keys", key))).exists();
    } catch (err) {
      console.error(err);
      return setError("dl-error", authMessage(err));
    }
    if (!listed) {
      await fileRequest({ firstName, lastName, email, phone });
      return setError("dl-info", REQUEST_FILED);
    }

    const throttled = smsThrottleMessage();
    if (throttled) {
      logEvent("sms_request", false, phone, "throttled");
      return setError("dl-error", throttled);
    }
    recordSmsRequest();

    recaptcha ||= new RecaptchaVerifier(auth, "dl-recaptcha", { size: "invisible" });
    confirmation = await signInWithPhoneNumber(auth, phone, recaptcha);
    pendingSignup = { loginFirstName: firstName, loginLastName: lastName, email };
    pendingPhone = phone;
    logEvent("sms_request", true, phone);
    $("dl-code-note").textContent = `שלחנו קוד אימות ב-SMS למספר ${$("dl-phone").value.trim()}.`;
    $("dl-code").value = "";
    setError("dl-code-error", "");
    showStep("code");
    $("dl-code").focus();
  } catch (err) {
    console.error(err);
    // A used/failed verifier cannot be reused.
    recaptcha?.clear();
    recaptcha = null;
    setError("dl-error", authMessage(err));
    logEvent("sms_request", false, phone, err?.code);
  } finally {
    btn.disabled = false;
  }
});

// ── Step 2: SMS code → signed in (onAuthStateChanged takes over) ─────────────
$("dl-code-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  setError("dl-code-error", "");
  const code = $("dl-code").value.trim();
  if (!/^\d{6}$/.test(code)) return setError("dl-code-error", "הקוד הוא בן 6 ספרות.");

  const btn = $("dl-code-submit");
  btn.disabled = true;
  try {
    await confirmation.confirm(code);
    logEvent("code_verify", true, pendingPhone);
  } catch (err) {
    console.error(err);
    setError("dl-code-error", authMessage(err));
    logEvent("code_verify", false, pendingPhone, err?.code);
  } finally {
    btn.disabled = false;
  }
});

$("dl-back").addEventListener("click", () => showStep("details"));
$("dl-logout").addEventListener("click", async () => {
  await logEvent("logout", true, auth.currentUser?.phoneNumber);
  signOut(auth);
});

// ── Preview: delegates.html?preview=1 ────────────────────────────────────────
// Shows the members view without signing in, so reviewers can comment on it.
// Safe only while that view is plain HTML in this (public) page; anything
// loaded from Firestore later stays behind the rules and will not appear here.
const PREVIEW = new URLSearchParams(location.search).has("preview");
if (PREVIEW) {
  $("dl-preview").hidden = false;
  $("dl-hello").textContent = "(תצוגה מקדימה)";
  $("dl-logout").hidden = true;
  showView("dl-members");
}

// ── Session → gate on the delegates list ─────────────────────────────────────
onAuthStateChanged(auth, async (user) => {
  if (PREVIEW) return;
  if (!user?.phoneNumber) {
    showStep("details");
    showView("dl-login");
    return;
  }

  // A fresh login just cleared the SMS step; otherwise this is a returning session.
  const action = pendingSignup ? "login" : "visit";
  const phone = user.phoneNumber;
  const ref = doc(db, "delegates", phone);
  let delegate = null;
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) delegate = snap.data();
  } catch (err) {
    console.error(err);
  }

  if (!delegate || delegate.blocked === true) {
    pendingSignup = null;
    await logEvent(action, false, phone, delegate ? "blocked" : "not_listed");
    await signOut(auth); // re-enters this handler and shows the login view
    setError("dl-error", delegate ? BLOCKED : NOT_LISTED);
    return;
  }

  if (pendingSignup) {
    try {
      await updateDoc(ref, {
        ...pendingSignup,
        confirmedDelegate: true,
        acceptsMessages: true,
        acceptsEthics: true,
        uid: user.uid,
        signedUpAt: serverTimestamp(),
      });
    } catch (err) {
      console.error("Failed to record delegate signup:", err);
    }
    pendingSignup = null;
  }
  logEvent(action, true, phone);

  $("dl-hello").textContent = delegate.firstName || fullName(delegate);
  showView("dl-members");
});
