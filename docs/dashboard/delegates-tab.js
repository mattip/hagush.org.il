// Dashboard "צירים" tab: the delegates list and the delegates-area activity log.
// Admin only — firestore.rules deny these collections to every other role.

import {
  addDoc,
  collection,
  deleteField,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { escapeHtml } from "../js/utils/html-escape.js";
import { toDate } from "../js/utils/format.js";
import { delegateKey, fullName, toE164 } from "../js/utils/delegate-key.js";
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

const ACTION_LABELS = {
  precheck: "בדיקת שם וטלפון",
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
};

// ── Data ─────────────────────────────────────────────────────────────────────

const fetchDelegates = async (db) => {
  const snapshot = await getDocs(collection(db, "delegates"));
  return snapshot.docs
    .map((d) => ({ phone: d.id, ...d.data() }))
    .sort((a, b) =>
      `${a.lastName || ""} ${fullName(a)}`.localeCompare(`${b.lastName || ""} ${fullName(b)}`, "he"));
};

const fetchEvents = async (db) => {
  const snapshot = await getDocs(
    query(collection(db, "delegate_events"), orderBy("ts", "desc"), limit(EVENTS_LIMIT))
  );
  return snapshot.docs.map((d) => d.data());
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
      <td class="muted" dir="ltr">${escapeHtml(d.email || "—")}</td>
      <td>${loggedIn}</td>
      <td>
        ${blocked ? '<span class="chip rose">חסום/ה</span>' : '<span class="muted">לא</span>'}
        <button class="${blocked ? "btn" : "bo-del"}" data-block-phone="${escapeHtml(d.phone)}"
                data-block="${blocked ? "0" : "1"}">${blocked ? "הסרת חסימה" : "חסימה"}</button>
      </td>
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
          <tr><th>שם פרטי</th><th>שם משפחה</th><th>טלפון</th><th>אימייל</th><th>נכנס/ה לאתר</th><th>חסום/ה</th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="6"><div class="empty">רשימת הצירים ריקה</div></td></tr>'}</tbody>
      </table>
    </div>
  </details>`;
};

const renderEventsSection = (events, nameByPhone) => {
  const rows = events.map((ev) => {
    const detail = DETAIL_LABELS[ev.detail] || ev.detail || "";
    const who = [
      escapeHtml(nameByPhone.get(ev.phone) || ""),
      ev.phone ? `<span dir="ltr">${escapeHtml(ev.phone)}</span>` : "",
    ].filter(Boolean).join(" · ");
    return `<tr>
      <td class="num">${formatDateTime(ev.ts)}</td>
      <td>${escapeHtml(ACTION_LABELS[ev.action] || ev.action || "—")}</td>
      <td><span class="chip ${ev.success ? "green" : "rose"}">${ev.success ? "הצלחה" : "כישלון"}</span></td>
      <td>${who || "—"}</td>
      <td class="muted"><bdi>${escapeHtml([detail, ev.by].filter(Boolean).join(" · "))}</bdi></td>
    </tr>`;
  }).join("");

  return `<details open>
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

  let delegates, events, synced;
  try {
    [delegates, events] = await Promise.all([fetchDelegates(db), fetchEvents(db)]);
    synced = await syncDelegateKeys(db, delegates);
  } catch (e) {
    console.error(e);
    container.innerHTML =
      '<div class="empty">שגיאה בטעינת הנתונים: ' + escapeHtml(e?.code || e?.message || e) + "</div>";
    return;
  }

  const nameByPhone = new Map(delegates.map((d) => [d.phone, fullName(d)]));
  container.innerHTML =
    `<div class="grid4" style="margin-top:50px">
      ${statCard("צירים ברשימה", delegates.length)}
      ${statCard("נכנסו לאתר", delegates.filter((d) => d.signedUpAt).length)}
      ${statCard("חסומים", delegates.filter((d) => d.blocked === true).length)}
    </div>
    <div style="margin-top:24px">
      ${synced ? `<p class="bo-msg ok">רשימת הכניסה עודכנה (${synced} שינויים).</p>` : ""}
      <p>
        <label class="btn">ייבוא צירים מקובץ CSV
          <input type="file" id="dl-csv" accept=".csv,text/csv" class="hidden" />
        </label>
        <span class="muted">עמודות: שם פרטי, שם משפחה, טלפון, אימייל (לא חובה). צירים קיימים מתעדכנים, אף אחד לא נמחק.</span>
      </p>
      ${renderDelegatesSection(delegates)}
      ${renderEventsSection(events, nameByPhone)}
    </div>`;

  const logAdminEvent = async (action, success, phone, detail) => {
    try {
      await addDoc(collection(db, "delegate_events"), {
        action, success, phone, detail: String(detail).slice(0, 100), by: adminEmail, ts: serverTimestamp(),
      });
    } catch (err) {
      console.error("activity log failed:", err);
    }
  };

  // CSV import: adds new delegates and updates first/last names; never deletes anyone and
  // never touches login state (signedUpAt, blocked, …).
  container.onchange = async (e) => {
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
      `${parsed.rows.length} צירים בקובץ: ${fresh} חדשים, ${parsed.rows.length - fresh} קיימים.` +
      (parsed.skipped.length
        ? `\n${parsed.skipped.length} שורות ידולגו (חסר שם או טלפון נייד לא תקין): שורות ${parsed.skipped.slice(0, 20).join(", ")}`
        : "");
    if (!parsed.rows.length || !confirm(summary + "\n\nלייבא?")) {
      if (!parsed.rows.length) alert(summary);
      e.target.value = "";
      return;
    }

    let success = true;
    let detail = `${fresh} new, ${parsed.rows.length - fresh} updated, ${parsed.skipped.length} skipped`;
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
    } catch (err) {
      console.error(err);
      success = false;
      detail = String(err?.code || err);
      alert("הייבוא נכשל: " + detail);
    }
    await logAdminEvent("import", success, "", detail);
    loadDelegatesTab({ db, container, adminEmail });
  };

  // Replaced on every load, so the handler never stacks.
  container.onclick = async (e) => {
    const btn = e.target.closest("[data-block-phone]");
    if (!btn || btn.disabled) return;
    const phone = btn.dataset.blockPhone;
    const block = btn.dataset.block === "1";
    const name = nameByPhone.get(phone) || phone;
    if (block && !confirm(`לחסום את ${name}?`)) return;

    btn.disabled = true;
    let success = true;
    let detail = "";
    try {
      await updateDoc(doc(db, "delegates", phone), { blocked: block });
    } catch (err) {
      console.error(err);
      success = false;
      detail = String(err?.code || err).slice(0, 100);
      alert("הפעולה נכשלה: " + detail);
    }
    await logAdminEvent(block ? "block" : "unblock", success, phone, detail);
    loadDelegatesTab({ db, container, adminEmail });
  };
};
