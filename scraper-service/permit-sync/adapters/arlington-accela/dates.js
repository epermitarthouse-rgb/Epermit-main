"use strict";

/**
 * Arlington uses more than one calendar order. Callers name the field's order.
 * A shared parser would swap Accela dates and ePlan grid dates.
 *
 *   accelaDate     MM/DD/YYYY  record headers, attachments, supporting-document dates
 *   eplanGridDate  DD/MM/YYYY  ePlan grid create dates and approved-document dates
 *
 * 12/31/9999 and 31/12/9999 are empty due dates, not a real deadline.
 */

const PLACEHOLDER = /^(?:12\/31\/9999|31\/12\/9999)$/;
const SLASH = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function clean(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function iso(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

function accelaDate(value) {
  const s = clean(value);
  if (!s || PLACEHOLDER.test(s)) return null;
  const m = SLASH.exec(s);
  if (!m) return null;
  return iso(m[3], m[1], m[2]);
}

function eplanGridDate(value) {
  const s = clean(value);
  if (!s || PLACEHOLDER.test(s)) return null;
  const m = SLASH.exec(s);
  if (!m) return null;
  return iso(m[3], m[2], m[1]);
}

function dateForKind(value, kind) {
  return kind === "eplan-grid" ? eplanGridDate(value) : accelaDate(value);
}

module.exports = { accelaDate, eplanGridDate, dateForKind };
