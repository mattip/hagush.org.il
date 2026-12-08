// Fingerprint of a delegate's name + phone, used as a doc id in delegate_keys.
// The login page looks its fingerprint up before asking for an SMS; the
// dashboard writes one per delegate. Both sides must normalise identically,
// so any change here needs the dashboard's צירים tab reopened to rebuild them.

/** 05X-XXXXXXX / 5XXXXXXXX / +9725XXXXXXXX / 9725XXXXXXXX → +9725XXXXXXXX, or null. */
export const toE164 = (raw) => {
  let d = String(raw).replace(/\D/g, "");
  if (d.startsWith("972")) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  return /^5\d{8}$/.test(d) ? "+972" + d : null;
};

/** Strip niqqud, spaces and punctuation so "בן-דוד" and "בן דוד" compare equal. */
export const normalizeName = (name) =>
  String(name || "")
    .normalize("NFKC")
    .replace(/[֑-ׇ]/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();

/**
 * A delegate's display name. Docs created before the first/last split carry
 * only a single `name`.
 * @param {{firstName?: string, lastName?: string, name?: string}} d
 */
export const fullName = (d) =>
  [d?.firstName, d?.lastName].filter(Boolean).join(" ").trim() || d?.name || "";

/**
 * @param {string} name  - full name ("first last"); spacing is ignored, order is not
 * @param {string} phone - E.164, e.g. +972501234567
 * @returns {Promise<string>} 64 hex chars (SHA-256)
 */
export const delegateKey = async (name, phone) => {
  const bytes = new TextEncoder().encode(normalizeName(name) + "|" + phone);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
