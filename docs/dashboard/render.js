// Rendering — HTML generation only.
// No data fetching, no auth, no global state.
// All functions receive their data as arguments.

import { escapeHtml } from "../js/utils/html-escape.js";
import { formatRelativeTime, toDate } from "../js/utils/format.js";
import { getById, createHelpTooltip } from "../js/utils/dom.js";
import { chevron as createChevron } from "./chevron.component.js";

const RECENT_ROWS_LIMIT = 50;

const NUMBER_FORMATTER = new Intl.NumberFormat("he-IL");

const createStatCard = (label, value, subtext, helpText) =>
  `<div class="stat">
    <p class="label">${escapeHtml(label)} ${helpText ? createHelpTooltip(helpText) : ""}</p>
    <p class="value">${value}</p>
    ${subtext ? `<p class="sub">${subtext}</p>` : ""}
  </div>`;

const createPartyChips = (reg) => {
  if (reg.partyRegistered === true)
    return '<span class="chip green">סימנ/ה שכבר התפקד/ה</span>';
  if (reg.partyRegistered === false)
    return '<span class="chip amber">סימנ/ה שלא התפקד/ה</span>';
  return '<span class="muted">—</span>';
};

const createCongressChip = (reg) => {
  if (reg.congressMember === true) return '<span class="chip green">ציר/ה</span>';
  if (reg.congressMember === false) return '<span class="muted">לא</span>';
  return '<span class="muted">—</span>';
};

const renderSubmissionsTable = (registrations, referrers, showEmail) => {
  const rows = registrations
    .slice()
    .sort((a, b) => (toDate(b.createdAt) || 0) - (toDate(a.createdAt) || 0))
    .slice(0, RECENT_ROWS_LIMIT);

  if (!rows.length) {
    const colSpan = showEmail ? 7 : 6;
    return `<tr><td colspan="${colSpan}"><div class="empty">אין הרשמות בטווח שנבחר</div></td></tr>`;
  }

  return rows.map((reg) => {
    const emailCell = showEmail
      ? `<td class="muted">${escapeHtml(reg.email || "—")}</td>`
      : "";
    return `<tr>
      <td>${escapeHtml(reg.name || "—")}</td>
      <td class="num">${escapeHtml(reg.phoneMasked || "")}</td>
      ${emailCell}
      <td class="muted">${escapeHtml(referrers.get(reg.referrer)?.name || reg.referrer || "—")}</td>
      <td>${createPartyChips(reg)}</td>
      <td>${createCongressChip(reg)}</td>
      <td class="muted">${formatRelativeTime(toDate(reg.createdAt))}</td>
    </tr>`;
  }).join("");
};

const renderRecentSubmissionsSection = (registrations, referrers, showEmail) => {
  const emailHeader = showEmail ? "<th>אימייל</th>" : "";

  return `<details open>
    <summary>
      <span class="sum-title">הרשמות אחרונות</span>
      <span class="sum-meta">${NUMBER_FORMATTER.format(registrations.length)} סה״כ ${createChevron()}</span>
    </summary>
    <div class="panel">
      <table>
        <thead>
          <tr>
            <th>שם</th>
            <th>טלפון</th>
            ${emailHeader}
            <th>מפנה</th>
            <th>התפקדות למפלגה</th>
            <th>ציר/ה בועידה</th>
            <th>נרשם/ה</th>
          </tr>
        </thead>
        <tbody>${renderSubmissionsTable(registrations, referrers, showEmail)}</tbody>
      </table>
    </div>
  </details>`;
};

const renderReferrerSection = (registrations, referrers) => {
  // Count registrations per referrer code
  const counts = new Map();
  for (const reg of registrations) {
    const code = reg.referrer || "";
    counts.set(code, (counts.get(code) || 0) + 1);
  }

  const rows = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([code, count]) => {
      const name = referrers.get(code)?.name || code || "—";
      return `<tr>
        <td class="num">${escapeHtml(code || "—")}</td>
        <td>${escapeHtml(name)}</td>
        <td class="num">${NUMBER_FORMATTER.format(count)}</td>
      </tr>`;
    })
    .join("");

  const body = rows || `<tr><td colspan="3"><div class="empty">אין נתוני הפניה</div></td></tr>`;

  return `<details open>
    <summary>
      <span class="sum-title">הפניות</span>
      <span class="sum-meta">${NUMBER_FORMATTER.format(counts.size)} מפנים ${createChevron()}</span>
    </summary>
    <div class="panel">
      <table>
        <thead>
          <tr><th>קוד</th><th>שם</th><th>הרשמות</th></tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
    </div>
  </details>`;
};

export const render = ({ registrations, referrers, userRole }) => {
  const showEmail = userRole === "admin";

  const lastRegistration = registrations
    .map((reg) => toDate(reg.createdAt))
    .filter(Boolean)
    .sort((a, b) => b - a)[0];

  getById("kpi-row").innerHTML = createStatCard(
    "הרשמות",
    NUMBER_FORMATTER.format(registrations.length),
    `אחרון: ${lastRegistration ? formatRelativeTime(lastRegistration) : "—"}`,
    "סך ההרשמות שהתקבלו דרך הטופס."
  );

  getById("sections").innerHTML = [
    renderReferrerSection(registrations, referrers),
    renderRecentSubmissionsSection(registrations, referrers, showEmail),
  ].join("");
};
