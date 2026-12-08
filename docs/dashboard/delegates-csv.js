// Parse a delegates CSV for the dashboard import. Pure: no DOM, no Firestore.

const HEADERS = {
  first: ["first name", "firstname", "first", "שם פרטי"],
  last: ["last name", "lastname", "last", "surname", "שם משפחה"],
  phone: ["phone", "mobile", "cell", "טלפון", "טלפון נייד", "נייד", "מספר טלפון"],
  email: ["email", "e-mail", "mail", "אימייל", "מייל", "דואל", 'דוא"ל', "דואר אלקטרוני"],
};

/**
 * Decode a CSV file's bytes. Excel writes UTF-8, UTF-16 ("Unicode text") or
 * the legacy Hebrew code page depending on which "save as" was picked.
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
export const decodeCsv = (buffer) => {
  const b = new Uint8Array(buffer);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b);
  // UTF-16 without a BOM: an ASCII header shows up as every other byte zero.
  if (b.length > 3 && b[1] === 0 && b[3] === 0) return new TextDecoder("utf-16le").decode(b);
  if (b.length > 3 && b[0] === 0 && b[2] === 0) return new TextDecoder("utf-16be").decode(b);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return new TextDecoder("windows-1255").decode(b);
  }
};

/** Split CSV text into rows of cells; handles quotes, embedded newlines and a BOM. */
const parseCsv = (text) => {
  text = text.replace(/^﻿/, "");
  const firstLine = text.split(/\r?\n/, 1)[0];
  const sep = [",", ";", "\t"].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];

  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
};

/**
 * @param {string} text - CSV file contents; first row is the header
 * @param {(raw: string) => string|null} toE164 - phone normaliser
 * @returns {{rows: {firstName: string, lastName: string, phone: string, email: string}[],
 *            names: {firstName: string, lastName: string}[], skipped: number[]}}
 *   rows have a valid mobile and are unique by phone (last one wins); names are
 *   the rows with an empty phone cell; skipped holds 1-based file line numbers
 *   of rows with a missing name or a phone that is not a valid mobile.
 */
export const parseDelegatesCsv = (text, toE164) => {
  const [header, ...lines] = parseCsv(text);
  if (!header) throw new Error("הקובץ ריק.");
  const titles = header.map((h) => h.trim().toLowerCase());
  // Exact header first; otherwise any header containing a telltale word, so a
  // typo like "ששם משפחה" or a longer title like "טלפון נייד של הציר" still works.
  const KEYWORDS = {
    first: ["פרטי", "first"],
    last: ["משפחה", "last", "surname"],
    phone: ["טלפון", "נייד", "phone", "mobile"],
    email: ["מייל", "mail"],
  };
  const col = (key) => {
    const exact = titles.findIndex((t) => HEADERS[key].includes(t));
    if (exact >= 0) return exact;
    return titles.findIndex((t) => (KEYWORDS[key] || []).some((word) => t.includes(word)));
  };
  const idx = { first: col("first"), last: col("last"), phone: col("phone"), email: col("email") };
  if (idx.first < 0 || idx.last < 0) {
    throw new Error(
      "לא נמצאו העמודות הדרושות בשורת הכותרת. צריך עמודות נפרדות: שם פרטי, שם משפחה (וטלפון, אם יש).\n" +
        "הכותרות שנמצאו בקובץ: " + header.map((h) => JSON.stringify(h)).join(", ")
    );
  }

  const byPhone = new Map();
  const names = new Map(); // "first|last" → row, for delegates with no phone
  const skipped = [];
  lines.forEach((line, i) => {
    const get = (j) => (j >= 0 ? (line[j] || "").trim() : "");
    const clean = (j) => get(j).replace(/\s+/g, " ").slice(0, 100);
    const firstName = clean(idx.first);
    const lastName = clean(idx.last);
    const rawPhone = get(idx.phone);
    const phone = toE164(rawPhone);
    if (!firstName || !lastName || (rawPhone && !phone)) return skipped.push(i + 2);
    if (!phone) return names.set(`${firstName}|${lastName}`, { firstName, lastName });
    byPhone.set(phone, { firstName, lastName, phone, email: get(idx.email).slice(0, 254) });
  });
  return { rows: [...byPhone.values()], names: [...names.values()], skipped };
};
