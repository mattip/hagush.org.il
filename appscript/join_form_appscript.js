// To update: go to https://script.google.com/home/project
//

// ── Configuration ────────────────────────────────────────────────
const SECRET_TOKEN    = 'NachshavBaot2026';   // change if you like
const RATE_LIMIT_MAX  = 20;   // max submissions per window
const RATE_LIMIT_SECS = 3600; // 1 hour

// Popup-open analytics (anonymous). Separate sheet + separate cap so a
// traffic spike on the candidates page can never block real signups.
const EVENTS_SHEET_ID = '1RCPQfE7ZPG6_rAmwBfn6qV2sFzvcZx9Rr2ZudkA9M2s';
const EVENT_RATE_MAX  = 4000;   // safety valve: stop logging past this many / window
const EVENT_RATE_SECS = 3600;   // 1 hour
const EVENT_COLUMNS = [
  'server_time', 'client_ts', 'candidateId', 'candidateName', 'via',
];

// Delegates area: a login attempt by someone not on the delegates list files a
// request (in Firestore, by the page) and pings this script to email the admins.
// Comma-separated addresses. Own hourly cap so a flood can neither block real
// signups nor burn the daily MailApp quota.
const DELEGATE_ALERT_EMAILS    = 'matti.picus@gmail.com';
const DELEGATE_ALERT_RATE_MAX  = 30;
const DELEGATE_ALERT_RATE_SECS = 3600;
const DELEGATE_DASHBOARD_URL   = 'https://hagush.org.il/dashboard/#delegates';

// Join form
const JOIN_SHEET_ID      = '1aqY3Mi045S0oD6cCuPaPhto5kWWZd_MM6mnCb6lvwbQ';
// Questions form
const QUESTIONS_SHEET_ID = '1USJ73gtWzgZm5tXczp0S-EFn34mbxIoS8AfbKd7XX6k';


// ── Column headers ────────────────────────────────────────────────
const JOIN_COLUMNS = [
  'Timestamp', 'איך הגעת', 'first_name', 'family_name',
  'tel', 'registered', 'home', 'id_num', 'referrer', 'email', 'congress',
];

// referrer index (?referrer=N, 1-based) -> name. Edit/extend this list as needed.
const REFERRERS = [
  'נופר בן צור',          //  1
  'פולה קויש',            //  2
  'דורית זמיר',           //  3
  'ציון רקנטי',           //  4
  'אורלי באר שגב',        //  5
  'צור משעל',             //  6
  'רותי בן יקר',          //  7
  'אילון ורטהיים',        //  8
  'עידית אלכסנדרוביץ',    //  9
  'עמוס דורון',           // 10
  'צפי שומר',             // 11
  'דורי סלע',             // 12
  'שבתאי גבאי',           // 13
  'ראובן קוסט',           // 14
  'נגה בר-און',           // 15
  'אוסנת נויה פריש',      // 16
  'טל קורנט',             // 17
  'ליאור צ’רבינסקי',      // 18
  'לילך אברמוביץ',        // 19
  'יפתח שטיין',           // 20
  'גיא אדוט',             // 21
  'בשמת אילת בן יעקב',    // 22
  'דפנה מילר',            // 23
  'נורית מלניק',          // 24
  'הילה גולן',            // 25
];

function editDistance(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({length: m + 1}, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1]
                 : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
  return dp[m][n];
}

function referrerName(idx, source) {
  const n = parseInt(idx, 10);
  if (n >= 1 && n <= REFERRERS.length) return REFERRERS[n - 1];

  // idx is invalid — try fuzzy-matching source against the REFERRERS list
  const candidate = (source || idx || '').trim();
  if (candidate) {
    let best = null, bestDist = 3;   // accept only ≤ 2 edits
    for (const name of REFERRERS) {
      const d = editDistance(candidate, name);
      if (d < bestDist) { bestDist = d; best = name; }
    }
    if (best) return best;
  }

  return candidate;   // no close match: keep raw value so nothing is lost
}
const QUESTION_COLUMNS = [
  'Timestamp', 'מועמד.ת', 'שם', 'טלפון', 'אימייל', 'יישוב', 'התפקדות', 'שאלה',
  'חבר.ת ועידה', 'חבר.ת הסתדרות',
];

// 'yes' / 'no' / missing → yesText / noText / '' (blank stays blank, not "no")
function yesNo(v, yesText = 'כן', noText = 'לא') {
  return v === 'yes' ? yesText : v === 'no' ? noText : '';
}

// ── Rate limiting via PropertiesService ──────────────────────────
function checkRateLimit() {
  const props = PropertiesService.getScriptProperties();
  const now   = Math.floor(Date.now() / 1000);

  let window = parseInt(props.getProperty('rl_window') || '0');
  let count  = parseInt(props.getProperty('rl_count')  || '0');

  if (now - window > RATE_LIMIT_SECS) {
    window = now;
    count  = 0;
  }

  count++;
  props.setProperties({ rl_window: String(window), rl_count: String(count) });

  return count <= RATE_LIMIT_MAX;
}

// Separate rolling cap for analytics events — keeps event volume off the
// form limiter and gives a hard ceiling so we never blow Apps Script quotas.
function checkEventCap() {
  const props = PropertiesService.getScriptProperties();
  const now   = Math.floor(Date.now() / 1000);

  let window = parseInt(props.getProperty('ev_window') || '0');
  let count  = parseInt(props.getProperty('ev_count')  || '0');

  if (now - window > EVENT_RATE_SECS) {
    window = now;
    count  = 0;
  }

  count++;
  props.setProperties({ ev_window: String(window), ev_count: String(count) });

  return count <= EVENT_RATE_MAX;
}

// ── Helper: append a row, creating a bold header row if empty ─────
function appendRow(sheetId, columns, values) {
  const sheet = SpreadsheetApp.openById(sheetId).getSheets()[0];
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(columns);
    sheet.getRange(1, 1, 1, columns.length).setFontWeight('bold');
  }
  const rowBefore = sheet.getLastRow();
  sheet.appendRow(values);
  if (sheet.getLastRow() <= rowBefore) {
    throw new Error("appendRow silently failed — check for active filters on sheet " + sheetId);
  }
}

// ── Helper: log rejected submissions to a "rejections" tab ────────
function logRejection(reason, data) {
  try {
    const ss = SpreadsheetApp.openById(JOIN_SHEET_ID);
    let sheet = ss.getSheetByName('rejections');
    if (!sheet) {
      sheet = ss.insertSheet('rejections');
      sheet.appendRow(['timestamp', 'reason', 'formType', 'firstName', 'phone', 'raw']);
      sheet.getRange(1, 1, 1, 6).setFontWeight('bold');
    }
    sheet.appendRow([
      new Date(),
      reason,
      data.formType || 'join',
      data.firstName || data.name || '',
      data.phone || '',
      JSON.stringify(data).substring(0, 500),
    ]);
  } catch (e) { Logger.log('logRejection error: ' + e); }

 // Email alert — separate try so it fires even if sheet logging failed
  try {
    if (reason.startsWith("sheet_error") || reason === "rate_limit") {
      MailApp.sendEmail({
        to: "matti.picus@gmail.com",
        subject: "⚠ טופס נדחה: " + reason,
        body: "סיבה: " + reason + "\n"
          + "סוג: " + (data.formType || "join") + "\n"
          + "נתונים: " + JSON.stringify(data).substring(0, 300),
      });
    }
  } catch (e) { Logger.log('email alert error: ' + e); }
}

// ── Main POST handler ─────────────────────────────────────────────
function doPost(e) {
  const output = ContentService.createTextOutput();
  output.setMimeType(ContentService.MimeType.JSON);

  function respond(ok, message) {
    output.setContent(JSON.stringify({ ok, message }));
    return output;
  }

  // Parse body
  let data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (_) {
    logRejection('parse_error', { raw: (e.postData.contents || '').substring(0, 200) });
    return respond(false, 'invalid request');
  }

  // 1. Token check
  if (data._token !== SECRET_TOKEN) {
    logRejection('bad_token', data);
    return respond(false, 'forbidden');
  }

  // 2. Honeypot — field named "website" should be empty (filled by bots)
  if (data.website) {
    logRejection('honeypot', data);
    return respond(true, 'received');  // silently accept
  }

  // 2.5 Analytics events — handled BEFORE the form rate limit so popup pings
  //     never consume the signup budget. Anonymous; own cap; failures ignored.
  if ((data.formType || '') === 'event') {
    try { handleEvent(data); } catch (err) { Logger.log('event error: ' + err); }
    return respond(true, 'ok');
  }

  // 2.6 Delegate request alerts — own cap, same reasoning as events.
  if ((data.formType || '') === 'delegate_request') {
    try { handleDelegateRequest(data); } catch (err) { Logger.log('delegate alert error: ' + err); }
    return respond(true, 'ok');
  }

  // 3. Rate limit (forms only)
  if (!checkRateLimit()) {
    logRejection('rate_limit', data);
    return respond(false, 'too many requests');
  }

  // 4. Route by form type
  const type = data.formType || 'join';
  try {
    if (type === 'question') {
      return handleQuestion(data, respond);
    }
    return handleJoin(data, respond);
  } catch (err) {
    Logger.log('Sheet error: ' + err.toString());
    logRejection('sheet_error: ' + err.toString(), data);
    return respond(false, 'sheet error');
  }
}

// ── Join form 
function handleJoin(data, respond) {
  const required = ['firstName', 'lastName', 'phone'];
  for (const field of required) {
    if (!data[field] || String(data[field]).trim() === '') {
      logRejection('missing: ' + field, data);
      return respond(false, `missing field: ${field}`);
    }
  }

  appendRow(JOIN_SHEET_ID, JOIN_COLUMNS, [
    new Date(),
    data.source      || '',
    data.firstName   || '',
    data.lastName    || '',
    data.phone       || '',
    yesNo(data.registered, 'התפקד/ה', 'לא התפקד/ה'),
    data.city        || '',
    data.idNumber    || '',
    referrerName(data.referrer, data.source),
    data.email       || '',
    yesNo(data.congressMember),
  ]);

  return respond(true, 'תודה! הפרטים התקבלו בהצלחה');
}

// ── Analytics event (anonymous popup opens) 
function handleEvent(data) {
  if (data.event !== 'candidate_open') return;   // only known events
  if (!EVENTS_SHEET_ID) return;                   // not configured yet
  if (!checkEventCap()) return;                   // safety valve hit → drop

  // Bursts of concurrent opens can collide on append; a short lock serializes
  // writes. If we can't get it quickly, drop the ping (analytics, not critical).
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(500)) return;
  try {
    appendRow(EVENTS_SHEET_ID, EVENT_COLUMNS, [
      new Date(),                 // server arrival time
      data.ts           || '',    // client time-of-click (ISO, with offset)
      data.candidateId  || '',
      data.candidateName|| '',
      data.via          || '',
    ]);
  } finally {
    lock.releaseLock();
  }
}
function handleQuestion(data, respond) {
  const required = ['name', 'phone', 'question'];
  for (const field of required) {
    if (!data[field] || String(data[field]).trim() === '') {
      logRejection('missing: ' + field, data);
      return respond(false, `missing field: ${field}`);
    }
  }

  appendRow(QUESTIONS_SHEET_ID, QUESTION_COLUMNS, [
    new Date(),
    data.candidate   || '',
    data.name        || '',
    data.phone       || '',
    data.email       || '',
    data.city        || '',
    yesNo(data.registered, 'התפקד/ה', 'לא התפקד/ה'),
    data.question    || '',
    yesNo(data.congressMember),
    yesNo(data.histadrutMember),
  ]);

  return respond(true, 'תודה! השאלה התקבלה');
}

// ── Delegate request alert (email only; the request itself is in Firestore) 
function checkDelegateAlertCap() {
  const props = PropertiesService.getScriptProperties();
  const now   = Math.floor(Date.now() / 1000);

  let window = parseInt(props.getProperty('dr_window') || '0');
  let count  = parseInt(props.getProperty('dr_count')  || '0');

  if (now - window > DELEGATE_ALERT_RATE_SECS) {
    window = now;
    count  = 0;
  }

  count++;
  props.setProperties({ dr_window: String(window), dr_count: String(count) });

  return count <= DELEGATE_ALERT_RATE_MAX;
}

function handleDelegateRequest(data) {
  if (!checkDelegateAlertCap()) return;   // cap hit → drop; the dashboard still lists it
  const clip = (v, n) => String(v || '').replace(/[\r\n]+/g, ' ').substring(0, n);
  const name = (clip(data.firstName, 100) + ' ' + clip(data.lastName, 100)).trim();
  MailApp.sendEmail({
    to: DELEGATE_ALERT_EMAILS,
    subject: 'בקשת כניסה לאזור הצירים: ' + name,
    body: 'מישהו שאינו ברשימת הצירים ניסה להיכנס לאזור הצירים, ונפתחה עבורו בקשה.\n\n'
      + 'שם: ' + name + '\n'
      + 'טלפון: ' + clip(data.phone, 30) + '\n'
      + 'אימייל: ' + clip(data.email, 254) + '\n\n'
      + 'לאישור או דחייה: ' + DELEGATE_DASHBOARD_URL + '\n',
  });
}

// ── Verify endpoint is live ───────────────────────────────────────
function doGet() {
  return ContentService
    .createTextOutput('Form endpoint is live.')
    .setMimeType(ContentService.MimeType.TEXT);
}

// ── Manual tests ──────────────────────────────────────────────────
function test_join() {
  const fakeEvent = { postData: { contents: JSON.stringify({
    _token: SECRET_TOKEN, website: '', source: 'whatsapp',
    firstName: 'ישראל', lastName: 'ישראלי', phone: '050-0000000',
    registered: 'yes', congressMember: '', city: 'תל אביב', idNumber: '', email: 'test@example.com',
  }) } };
  Logger.log(doPost(fakeEvent).getContent());
}

function test_question() {
  const fakeEvent = { postData: { contents: JSON.stringify({
    _token: SECRET_TOKEN, formType: 'question', website: '',
    candidate: 'נעמה לזימי', name: 'ישראל ישראלי', phone: '050-0000000',
    email: 'test@example.com', city: 'תל אביב', registered: 'no', congressMember: 'yes', histadrutMember: 'no', question: 'מה עמדתך בנושא הדיור?',
  }) } };
  Logger.log(doPost(fakeEvent).getContent());
}

function test_event() {
  const fakeEvent = { postData: { contents: JSON.stringify({
    _token: SECRET_TOKEN, formType: 'event', event: 'candidate_open',
    candidateId: 'naama_l', candidateName: 'נעמה לזימי', via: 'card',
    ts: new Date().toISOString(),
  }) } };
  Logger.log(doPost(fakeEvent).getContent());  // needs EVENTS_SHEET_ID set
}
