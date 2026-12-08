// Dashboard "צירים" tab: the delegates list and the delegates-area activity log.
// Admin only — firestore.rules deny these collections to every other role.

import {
  addDoc,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { escapeHtml } from "../js/utils/html-escape.js";
import { toDate } from "../js/utils/format.js";
import { delegateKey, fullName, normalizeName, toE164 } from "../js/utils/delegate-key.js";
import { decodeCsv, parseDelegatesCsv } from "./delegates-csv.js";
import { chevron as createChevron } from "./chevron.component.js";

const EVENTS_LIMIT = 300;

const NUMBER_FORMATTER = new Intl.NumberFormat("he-IL");
const DATE_FORMATTER = new Intl.DateTimeFormat("he-IL", {
  timeZone: "Asia/Jerusalem",
  day: "2-digit", month: "2-digit", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const formatDateTime = (value) => {
  const d = toDate(value);
  return d ? DATE_FORMATTER.format(d) : "—";
};

// Pre-written WhatsApp text for someone whose request was just approved.
const SITE_URL = "https://hagush.org.il/delegates.html";
const approvalMessage = (firstName) =>
  `שלום ${firstName}, בקשתך להיכנס לאזור הצירים באתר עכשיו באות! אושרה.\n` +
  `להשלמת הכניסה: ${SITE_URL}\n` +
  "יש להקליד את השם ומספר הטלפון בדיוק כפי שמילאת בפעם הקודמת, ואז יישלח אליך קוד ב-SMS.";

/** "שליחת הודעה": opens WhatsApp on this number, optionally with a message typed in. */
const whatsappButton = (phone, text = "", label = "שליחת הודעה") =>
  `<a class="btn" style="text-decoration:none" target="_blank" rel="noopener"
      href="https://wa.me/${encodeURIComponent(phone.replace(/^\+/, ""))}${text ? "?text=" + encodeURIComponent(text) : ""}">${label}</a>`;

const ACTION_LABELS = {
  precheck: "בדיקת שם וטלפון",
  request: "בקשת כניסה",
  approve: "אישור בקשה",
  reject: "דחיית בקשה",
  clear: "ניקוי בקשה",
  email: "הוספת אימייל",
  sms_request: "בקשת קוד SMS",
  code_verify: "אימות קוד",
  login: "כניסה",
  visit: "ביקור חוזר",
  logout: "יציאה",
  block: "חסימה",
  unblock: "הסרת חסימה",
  import: "ייבוא מקובץ CSV",
};
const DETAIL_LABELS = {
  not_listed: "לא ברשימת הצירים",
  throttled: "יותר מדי בקשות מהדפדפן",
  no_match: "שם וטלפון לא תואמים",
  blocked: "חסום/ה",
  already_waiting: "כבר יש בקשה למספר הזה",
};
// Details of the form "<code>: <typed name>", written by triageRequests below.
const DETAIL_PREFIXES = {
  name_mismatch: "הטלפון ברשימה, השם לא תואם",
  blocked: "ציר/ה חסום/ה ניסה/תה להיכנס",
};
const describeDetail = (detail) => {
  if (!detail) return "";
  if (DETAIL_LABELS[detail]) return DETAIL_LABELS[detail];
  const [code, ...rest] = detail.split(": ");
  return DETAIL_PREFIXES[code] ? `${DETAIL_PREFIXES[code]} — הוקלד: ${rest.join(": ")}` : detail;
};

// ── Data ─────────────────────────────────────────────────────────────────────

/**
 * Listen to a query. `onChange(rows)` runs for the first result and again on
 * every change; `first` settles with that first result (or the error), so a
 * caller can wait for the data before drawing anything.
 * @returns {{stop: () => void, first: Promise<Object[]>}}
 */
const watch = (source, toRow, onChange) => {
  let stop;
  const first = new Promise((resolve, reject) => {
    stop = onSnapshot(
      source,
      (snapshot) => {
        const rows = snapshot.docs.map(toRow);
        resolve(rows);
        onChange(rows);
      },
      (err) => {
        console.error("listener failed:", err);
        reject(err);
      }
    );
  });
  return { stop, first };
};

const byLastName = (a, b) =>
  `${a.lastName || ""} ${fullName(a)}`.localeCompare(`${b.lastName || ""} ${fullName(b)}`, "he");

const watchDelegates = (db, onChange) =>
  watch(collection(db, "delegates"), (d) => ({ phone: d.id, ...d.data() }), (rows) => onChange(rows.sort(byLastName)));

const watchRequests = (db, onChange) =>
  watch(
    collection(db, "delegate_requests"),
    (d) => ({ phone: d.id, ...d.data({ serverTimestamps: "estimate" }) }),
    (rows) => onChange(rows.sort((a, b) => (toDate(b.ts) || 0) - (toDate(a.ts) || 0)))
  );

/**
 * Live activity log: `onChange` gets the latest rows now and again whenever a
 * row is added, by anyone, without reloading the tab.
 * @returns {() => void} call to stop listening
 */
const watchEvents = (db, onChange) =>
  onSnapshot(
    query(collection(db, "delegate_events"), orderBy("ts", "desc"), limit(EVENTS_LIMIT)),
    // "estimate" fills in the time of a row this browser just wrote, before the server confirms it.
    (snapshot) => onChange(snapshot.docs.map((d) => d.data({ serverTimestamps: "estimate" }))),
    (err) => console.error("activity log listener failed:", err)
  );

/** Normalised names of delegates we know by name only (no phone). */
const fetchNames = async (db) =>
  new Set((await getDocs(collection(db, "delegate_names"))).docs.map((d) => d.id));

/**
 * The login page files a request for every name + phone it cannot match, and
 * cannot know why the match failed. A pending request whose phone IS on the
 * delegates list is not something to approve:
 *  - same name: they were added since (import/approval) — drop it silently;
 *  - different name, or a blocked delegate: record an error in the activity
 *    log with the phone and the name that was typed (never the listed name)
 *    and drop it, so a corrected attempt can go through.
 * Dropping happens in the background; `busy` holds the phones being handled so
 * that the listener firing again meanwhile does not log the same error twice.
 * @returns {Object[]} the requests to show
 */
const triageRequests = (db, requests, delegates, logAdminEvent, busy) => {
  const byPhone = new Map(delegates.map((d) => [d.phone, d]));
  return requests.filter((req) => {
    const listed = byPhone.get(req.phone);
    if (!listed || req.status !== "pending") return true;
    if (busy.has(req.phone)) return false;
    busy.add(req.phone);

    const typed = fullName(req);
    const accepted = [fullName(listed), ...(Array.isArray(listed.aliases) ? listed.aliases : [])]
      .map(normalizeName);
    const blocked = listed.blocked === true;
    const sameName = accepted.includes(normalizeName(typed));
    // An approval writes the delegate and the request's new status together,
    // but another admin's browser can hear about the delegate first. Leave
    // such a request alone: its "approved" status is on its way.
    if (sameName && !blocked && listed.source === "request") return true;
    (async () => {
      if (blocked || !sameName) {
        await logAdminEvent("request", false, req.phone, `${blocked ? "blocked" : "name_mismatch"}: ${typed}`);
      }
      await deleteDoc(doc(db, "delegate_requests", req.phone));
    })()
      .catch((err) => console.error("request triage failed:", err))
      .finally(() => busy.delete(req.phone));
    return false;
  });
};

/**
 * Make delegate_keys match the delegates list: one fingerprint per name (and
 * per entry of an optional `aliases` array) for every delegate who is not
 * blocked. The login page checks these before sending an SMS, so a delegate
 * added in the Firebase console can only log in after an admin opens this tab.
 * @returns {Promise<number>} how many fingerprints were added or removed
 */
const syncDelegateKeys = async (db, delegates) => {
  const wanted = new Set();
  for (const d of delegates) {
    if (d.blocked === true) continue;
    const aliases = Array.isArray(d.aliases) ? d.aliases : [];
    for (const name of [fullName(d), ...aliases]) {
      if (name) wanted.add(await delegateKey(name, d.phone));
    }
  }
  const existing = new Set((await getDocs(collection(db, "delegate_keys"))).docs.map((d) => d.id));

  const changes = [
    ...[...wanted].filter((k) => !existing.has(k)).map((k) => ["set", k]),
    ...[...existing].filter((k) => !wanted.has(k)).map((k) => ["delete", k]),
  ];
  for (let i = 0; i < changes.length; i += 400) { // Firestore batch limit is 500
    const batch = writeBatch(db);
    for (const [op, key] of changes.slice(i, i + 400)) {
      const ref = doc(db, "delegate_keys", key);
      if (op === "set") batch.set(ref, {});
      else batch.delete(ref);
    }
    await batch.commit();
  }
  return changes.length;
};

/**
 * Sort a table's rows by the clicked header's column; a second click reverses.
 * A cell sorts by its data-v (numbers: dates, flags) when it has one, else by
 * its text. Empty cells ("—") go last in both directions.
 */
const sortByColumn = (th) => {
  const headers = [...th.parentElement.children];
  const col = headers.indexOf(th);
  const dir = th.dataset.sort === "asc" ? "desc" : "asc";
  for (const h of headers) {
    if (!("sort" in h.dataset)) continue;
    h.dataset.sort = h === th ? dir : "";
    h.querySelector("span").textContent = h === th ? (dir === "asc" ? "▲" : "▼") : "";
  }
  const value = (row) => {
    const cell = row.children[col];
    if (!cell) return "";
    if (cell.dataset.v !== undefined) return Number(cell.dataset.v);
    if (cell.querySelector("input")) return ""; // empty "add email" box = no value
    const text = cell.textContent.trim();
    return text === "—" ? "" : text;
  };
  const sign = dir === "asc" ? 1 : -1;
  const tbody = th.closest("table").tBodies[0];
  const rows = [...tbody.rows].sort((a, b) => {
    const x = value(a), y = value(b);
    if (typeof x === "number") return sign * (x - y);
    if (!x || !y) return (x ? 0 : 1) - (y ? 0 : 1);
    return sign * x.localeCompare(y, "he", { numeric: true });
  });
  tbody.append(...rows);
};

// ── Rendering ────────────────────────────────────────────────────────────────

const statCard = (label, value) =>
  `<div class="stat">
    <p class="label">${escapeHtml(label)}</p>
    <p class="value">${NUMBER_FORMATTER.format(value)}</p>
  </div>`;

const renderDelegatesSection = (delegates) => {
  const rows = delegates.map((d) => {
    const loggedIn = d.signedUpAt
      ? `<span class="chip green">כן</span> <span class="muted">${formatDateTime(d.signedUpAt)}</span>`
      : '<span class="muted">לא</span>';
    const blocked = d.blocked === true;
    return `<tr>
      <td>${escapeHtml(d.firstName || d.name || "—")}</td>
      <td>${escapeHtml(d.lastName || "—")}</td>
      <td class="num" dir="ltr">${escapeHtml(d.phone)}</td>
      <td class="muted" dir="ltr">${d.email
        ? escapeHtml(d.email)
        : `<input class="bo-input" type="email" dir="ltr" maxlength="254" placeholder="הוספת אימייל"
                  data-email-phone="${escapeHtml(d.phone)}" />`}</td>
      <td data-v="${toDate(d.signedUpAt)?.getTime() || 0}">${loggedIn}</td>
      <td data-v="${blocked ? 1 : 0}">
        ${blocked ? '<span class="chip rose">חסום/ה</span>' : '<span class="muted">לא</span>'}
        <button class="${blocked ? "btn" : "bo-del"}" data-act="${blocked ? "unblock" : "block"}"
                data-phone="${escapeHtml(d.phone)}">${blocked ? "הסרת חסימה" : "חסימה"}</button>
      </td>
      <td>${whatsappButton(d.phone)}</td>
    </tr>`;
  }).join("");

  return `<details open>
    <summary>
      <span class="sum-title">רשימת הצירים</span>
      <span class="sum-meta">${NUMBER_FORMATTER.format(delegates.length)} סה״כ ${createChevron()}</span>
    </summary>
    <div class="panel">
      <table>
        <thead>
          <tr>${["שם פרטי", "שם משפחה", "טלפון", "אימייל", "נכנס/ה לאתר", "חסום/ה"]
            .map((title) => `<th data-sort style="cursor:pointer;user-select:none" title="לחצו למיון">${title} <span class="muted"></span></th>`)
            .join("")}<th></th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="7"><div class="empty">רשימת הצירים ריקה</div></td></tr>'}</tbody>
      </table>
    </div>
  </details>`;
};

const STATUS_CHIPS = {
  pending: '<span class="chip amber">ממתינה</span>',
  approved: '<span class="chip green">אושרה</span>',
  rejected: '<span class="chip rose">נדחתה</span>',
};

/**
 * @param {Object[]} requests - after triage: none of the pending ones is a listed phone
 * @param {Set<string>} names - normalised names known without a phone
 * @param {Map<string, string>} phoneByName - normalised delegate name → that delegate's phone
 */
const renderRequestsSection = (requests, names, phoneByName, open = true) => {
  const rows = requests.map((req) => {
    const phone = escapeHtml(req.phone);
    const key = normalizeName(fullName(req));
    const claimedBy = phoneByName.get(key);
    const nameCheck =
      claimedBy && claimedBy !== req.phone
        ? '<span class="chip rose">השם כבר רשום עם מספר אחר</span>'
        : names.has(key)
          ? '<span class="chip green">מופיע ברשימת השמות</span>'
          : '<span class="muted">לא נמצא ברשימת השמות</span>';
    const act = (name, label, cls = "btn") =>
      `<button class="${cls}" data-act="${name}" data-phone="${phone}">${label}</button>`;
    const actions = {
      pending: act("approve", "אישור", "bo-save") + " " + act("reject", "דחייה", "bo-del") + " " + whatsappButton(req.phone),
      approved: whatsappButton(req.phone, approvalMessage(req.firstName || ""), "הודעת אישור בוואטסאפ") + " " + act("clear", "ניקוי"),
      rejected: whatsappButton(req.phone) + " " + act("clear", "ניקוי"),
    };
    return `<tr>
      <td>${escapeHtml(req.firstName || "—")}</td>
      <td>${escapeHtml(req.lastName || "—")}</td>
      <td class="num" dir="ltr">${phone}</td>
      <td class="muted" dir="ltr">${escapeHtml(req.email || "—")}</td>
      <td class="num">${formatDateTime(req.ts)}</td>
      <td>${req.status === "pending" ? nameCheck : ""}</td>
      <td>${STATUS_CHIPS[req.status] || escapeHtml(req.status || "")}</td>
      <td style="white-space:nowrap">${actions[req.status] || act("clear", "ניקוי")}</td>
    </tr>`;
  }).join("");

  const pending = requests.filter((r) => r.status === "pending").length;
  return `<details ${open ? "open" : ""}>
    <summary>
      <span class="sum-title">בקשות כניסה</span>
      <span class="sum-meta">${NUMBER_FORMATTER.format(pending)} ממתינות ${createChevron()}</span>
    </summary>
    <div class="panel">
      <table>
        <thead>
          <tr><th>שם פרטי</th><th>שם משפחה</th><th>טלפון</th><th>אימייל</th><th>התקבלה</th><th>בדיקת שם</th><th>מצב</th><th></th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="8"><div class="empty">אין בקשות</div></td></tr>'}</tbody>
      </table>
    </div>
  </details>`;
};

const renderEventsSection = (events, nameByPhone, open = true) => {
  const rows = events.map((ev) => {
    const detail = describeDetail(ev.detail);
    // A request comes from someone who did not match the list: show what they
    // typed (in the details), never the name the list holds for that phone.
    const isRequest = ev.action === "request";
    const who = [
      isRequest ? "" : escapeHtml(nameByPhone.get(ev.phone) || ""),
      ev.phone ? `<span dir="ltr">${escapeHtml(ev.phone)}</span>` : "",
    ].filter(Boolean).join(" · ");
    return `<tr>
      <td class="num">${formatDateTime(ev.ts)}</td>
      <td>${escapeHtml(ACTION_LABELS[ev.action] || ev.action || "—")}</td>
      <td><span class="chip ${ev.success ? "green" : "rose"}">${ev.success ? "הצלחה" : "כישלון"}</span></td>
      <td>${who || "—"}</td>
      <td class="muted"><bdi>${escapeHtml([detail, ev.by].filter(Boolean).join(" · "))}</bdi>
        ${isRequest && ev.phone ? whatsappButton(ev.phone) : ""}</td>
    </tr>`;
  }).join("");

  return `<details ${open ? "open" : ""}>
    <summary>
      <span class="sum-title">יומן פעילות</span>
      <span class="sum-meta">${NUMBER_FORMATTER.format(events.length)} אחרונות ${createChevron()}</span>
    </summary>
    <div class="panel">
      <table>
        <thead>
          <tr><th>תאריך ושעה</th><th>פעולה</th><th>תוצאה</th><th>ציר/ה</th><th>פרטים</th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="5"><div class="empty">אין פעילות עדיין</div></td></tr>'}</tbody>
      </table>
    </div>
  </details>`;
};

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * Load and render the delegates tab into `container`.
 * @param {{db: Object, container: HTMLElement, adminEmail: string}} deps
 */
export const loadDelegatesTab = async ({ db, container, adminEmail }) => {
  container.innerHTML = '<div class="empty"><span class="spinner"></span> טוען נתונים…</div>';

  const logAdminEvent = async (action, success, phone, detail) => {
    try {
      await addDoc(collection(db, "delegate_events"), {
        action, success, phone, detail: String(detail).slice(0, 100), by: adminEmail, ts: serverTimestamp(),
      });
    } catch (err) {
      console.error("activity log failed:", err);
    }
  };

  // Stop the previous load's listeners before this one starts its own.
  container._stopLive?.();
  const stops = [];
  container._stopLive = () => stops.splice(0).forEach((stop) => stop());

  // Live state. The delegates TABLE is drawn once per load (it holds the sort
  // order and the email boxes an admin may be typing in); the counters, the
  // requests table and the activity log redraw themselves as the data changes.
  let delegates = [];
  let requests = [];
  let nameByPhone = new Map();
  let phoneByName = new Map();
  let requestByPhone = new Map();
  let names, synced;
  const busy = new Set();
  const box = (id) => container.querySelector("#" + id);
  const wasOpen = (el) => el?.querySelector("details")?.open ?? true;

  const drawStats = () => {
    if (!box("dl-stats")) return; // first snapshot arrives before the page is drawn
    box("dl-stats").innerHTML =
      statCard("צירים ברשימה", delegates.length) +
      statCard("נכנסו לאתר", delegates.filter((d) => d.signedUpAt).length) +
      statCard("חסומים", delegates.filter((d) => d.blocked === true).length) +
      statCard("בקשות ממתינות", requests.filter((r) => r.status === "pending").length);
  };
  const drawRequests = () => {
    const el = box("dl-requests");
    if (el) el.innerHTML = renderRequestsSection(requests, names, phoneByName, wasOpen(el));
  };
  let lastEvents = null;
  const drawEvents = () => {
    const el = box("dl-events");
    if (el && lastEvents) el.innerHTML = renderEventsSection(lastEvents, nameByPhone, wasOpen(el));
  };

  const delegatesFeed = watchDelegates(db, (rows) => {
    delegates = rows;
    nameByPhone = new Map(rows.map((d) => [d.phone, fullName(d)]));
    phoneByName = new Map(rows.map((d) => [normalizeName(fullName(d)), d.phone]));
    drawStats();
  });
  stops.push(delegatesFeed.stop);

  try {
    [, names] = await Promise.all([delegatesFeed.first, fetchNames(db)]);
    synced = await syncDelegateKeys(db, delegates);
  } catch (e) {
    console.error(e);
    container._stopLive();
    container.innerHTML =
      '<div class="empty">שגיאה בטעינת הנתונים: ' + escapeHtml(e?.code || e?.message || e) + "</div>";
    return;
  }

  container.innerHTML =
    `<div class="grid4" id="dl-stats" style="margin-top:50px"></div>
    <div style="margin-top:24px">
      ${synced ? `<p class="bo-msg ok">רשימת הכניסה עודכנה (${synced} שינויים).</p>` : ""}
      <p>
        <label class="btn">ייבוא צירים מקובץ CSV
          <input type="file" id="dl-csv" accept=".csv,text/csv" class="hidden" />
        </label>
        <span class="muted">עמודות: שם פרטי, שם משפחה, טלפון, אימייל (לא חובה). צירים קיימים מתעדכנים, אף אחד לא נמחק.
          שורות בלי טלפון נשמרות כרשימת שמות (${NUMBER_FORMATTER.format(names.size)} כרגע) לבדיקת בקשות כניסה.</span>
      </p>
      <div id="dl-requests"><div class="empty"><span class="spinner"></span> טוען בקשות…</div></div>
      ${renderDelegatesSection(delegates)}
      <div id="dl-events"><div class="empty"><span class="spinner"></span> טוען יומן…</div></div>
    </div>`;
  drawStats();

  const requestsFeed = watchRequests(db, (rows) => {
    requests = triageRequests(db, rows, delegates, logAdminEvent, busy);
    requestByPhone = new Map(requests.map((r) => [r.phone, r]));
    drawRequests();
    drawStats();
  });
  requestsFeed.first.catch(() => {
    if (box("dl-requests")) box("dl-requests").innerHTML = '<div class="empty">שגיאה בטעינת הבקשות</div>';
  });
  stops.push(requestsFeed.stop);

  stops.push(watchEvents(db, (events) => {
    lastEvents = events;
    drawEvents();
  }));

  // CSV import: adds new delegates and updates first/last names; never deletes anyone and
  // never touches login state (signedUpAt, blocked, …).
  // The only field an admin may fill in by hand, and only while it is empty.
  // Saved in place when the box loses focus or Enter is pressed: no reload, so
  // the table keeps its sort order and scroll position.
  const saveEmail = async (box) => {
    const phone = box.dataset.emailPhone;
    const value = box.value.trim();
    if (!value) return;
    if (!box.checkValidity() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      box.style.borderColor = "var(--cta-600)";
      box.title = "כתובת האימייל אינה תקינה";
      return;
    }
    box.disabled = true;
    try {
      await updateDoc(doc(db, "delegates", phone), { email: value });
    } catch (err) {
      console.error(err);
      box.disabled = false;
      alert("השמירה נכשלה: " + (err?.code || err));
      logAdminEvent("email", false, phone, String(err?.code || err));
      return;
    }
    const delegate = delegates.find((d) => d.phone === phone);
    if (delegate) delegate.email = value;
    box.parentElement.textContent = value;
    logAdminEvent("email", true, phone, "");
  };

  container.onchange = async (e) => {
    if (e.target.dataset.emailPhone) return saveEmail(e.target);
    if (e.target.id !== "dl-csv" || !e.target.files[0]) return;
    let parsed;
    try {
      parsed = parseDelegatesCsv(decodeCsv(await e.target.files[0].arrayBuffer()), toE164);
    } catch (err) {
      alert(err.message);
      e.target.value = "";
      return;
    }
    const existing = new Map(delegates.map((d) => [d.phone, d]));
    const fresh = parsed.rows.filter((r) => !existing.has(r.phone)).length;
    const summary =
      `${parsed.rows.length} צירים עם טלפון בקובץ: ${fresh} חדשים, ${parsed.rows.length - fresh} קיימים.` +
      (parsed.names.length ? `\n${parsed.names.length} שמות בלי טלפון יישמרו ברשימת השמות.` : "") +
      (parsed.skipped.length
        ? `\n${parsed.skipped.length} שורות ידולגו (חסר שם, או טלפון שאינו נייד תקין): שורות ${parsed.skipped.slice(0, 20).join(", ")}`
        : "");
    const total = parsed.rows.length + parsed.names.length;
    if (!total || !confirm(summary + "\n\nלייבא?")) {
      if (!total) alert(summary);
      e.target.value = "";
      return;
    }

    let success = true;
    let detail = `${fresh} new, ${parsed.rows.length - fresh} updated, ${parsed.names.length} names only, ${parsed.skipped.length} skipped`;
    try {
      for (let i = 0; i < parsed.rows.length; i += 400) {
        const batch = writeBatch(db);
        for (const row of parsed.rows.slice(i, i + 400)) {
          // `name` is the single field used before the first/last split.
          const data = { firstName: row.firstName, lastName: row.lastName, name: deleteField() };
          // Keep an email the delegate typed at login over the one in the file.
          if (row.email && !existing.get(row.phone)?.email) data.email = row.email;
          batch.set(doc(db, "delegates", row.phone), data, { merge: true });
        }
        await batch.commit();
      }
      for (let i = 0; i < parsed.names.length; i += 400) {
        const batch = writeBatch(db);
        for (const row of parsed.names.slice(i, i + 400)) {
          const id = normalizeName(`${row.firstName} ${row.lastName}`);
          if (id) batch.set(doc(db, "delegate_names", id), row);
        }
        await batch.commit();
      }
    } catch (err) {
      console.error(err);
      success = false;
      detail = String(err?.code || err);
      alert("הייבוא נכשל: " + detail);
    }
    await logAdminEvent("import", success, "", detail);
    loadDelegatesTab({ db, container, adminEmail });
  };

  // Row buttons. Replaced on every load, so the handler never stacks.
  const ACTIONS = {
    block: (phone) => updateDoc(doc(db, "delegates", phone), { blocked: true }),
    unblock: (phone) => updateDoc(doc(db, "delegates", phone), { blocked: false }),
    // Adds the person to the delegates list as they typed themselves, which is
    // what they must type again to log in. The reload rebuilds the fingerprints.
    approve: async (phone) => {
      const req = requestByPhone.get(phone);
      const batch = writeBatch(db);
      batch.set(doc(db, "delegates", phone), {
        firstName: req.firstName,
        lastName: req.lastName,
        email: req.email || "",
        source: "request",
        approvedBy: adminEmail,
        approvedAt: serverTimestamp(),
      }, { merge: true });
      batch.update(doc(db, "delegate_requests", phone), { status: "approved", decidedBy: adminEmail });
      await batch.commit();
    },
    reject: (phone) =>
      updateDoc(doc(db, "delegate_requests", phone), { status: "rejected", decidedBy: adminEmail }),
    // Removes the request so the same phone can file a new one.
    clear: (phone) => deleteDoc(doc(db, "delegate_requests", phone)),
  };
  const CONFIRM = {
    block: (name) => `לחסום את ${name}?`,
    approve: (name) => `לאשר את ${name} כציר/ה? הכניסה לאתר תיפתח למספר הזה.`,
    reject: (name) => `לדחות את הבקשה של ${name}?`,
  };

  container.onclick = async (e) => {
    const header = e.target.closest("th[data-sort]");
    if (header) return sortByColumn(header);
    const btn = e.target.closest("button[data-act]");
    if (!btn || btn.disabled) return;
    const { act, phone } = btn.dataset;
    const req = requestByPhone.get(phone);
    // For a request, the name is the one that was typed, not one from the list.
    const name = (act in { approve: 1, reject: 1, clear: 1 } && req ? fullName(req) : nameByPhone.get(phone)) || phone;
    if (CONFIRM[act] && !confirm(CONFIRM[act](name))) return;

    btn.disabled = true;
    let success = true;
    let detail = req && act !== "block" && act !== "unblock" ? fullName(req) : "";
    try {
      await ACTIONS[act](phone);
    } catch (err) {
      console.error(err);
      success = false;
      detail = String(err?.code || err).slice(0, 100);
      alert("הפעולה נכשלה: " + detail);
    }
    await logAdminEvent(act, success, phone, detail);
    loadDelegatesTab({ db, container, adminEmail });
  };
};
