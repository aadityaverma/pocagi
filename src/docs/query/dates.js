// Excel serial dates, ISO output, and date phrases in questions.

const EPOCH = Date.UTC(1899, 11, 30);
export const serialToISO = (n) => new Date(EPOCH + Math.round(n) * 86400000).toISOString().slice(0, 10);
export const isoToSerial = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - EPOCH) / 86400000) : null;
};
export const serialParts = (n) => { const d = new Date(EPOCH + Math.round(n) * 86400000); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }; };
const ymd = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - EPOCH) / 86400000);
export const monthStart = (y, m) => ymd(y, m, 1);
export const monthEnd = (y, m) => ymd(y, m + 1, 0);

export const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MON3 = MONTHS.map((m) => m.slice(0, 3));
/** "Jan", "january", "Sept" -> 1..12; null otherwise. */
export function monthNumber(w) {
  const s = String(w).toLowerCase().replace(/\.$/, "");
  const i = MONTHS.indexOf(s);
  if (i >= 0) return i + 1;
  if (s === "sept") return 9;
  const j = MON3.indexOf(s);
  return j >= 0 && s.length === 3 ? j + 1 : null;
}

const MON = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/**
 * Date phrases in a question.
 * @param {string} q
 * @param {{min:number, max:number}|null} span the data's min and max serial in the table's date column
 * @returns {{kind:string, from:number, to:number, text:string, months?:number[], year?:number, quarter?:number}|null}
 *   from/to are serials (inclusive); months lists the month numbers when the phrase names months/quarters (for month-named columns)
 */
export function datePhrase(q, span) {
  const s = String(q).toLowerCase();
  const dataYear = span ? serialParts(span.max).y : new Date().getUTCFullYear();
  const yearM = /\b((?:19|20)\d{2})\b/.exec(s);
  const year = yearM ? Number(yearM[1]) : null;
  const Y = year ?? dataYear;

  let m;
  if ((m = /\b(?:last|past|previous|recent)\s+(\d+|one|two|three|four|five|six|twelve)\s+(day|week|month|year)s?\b/.exec(s)) && span) {
    const n = Number(m[1]) || { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, twelve: 12 }[m[1]];
    const p = serialParts(span.max);
    let from;
    if (m[2] === "day") from = span.max - n + 1;
    else if (m[2] === "week") from = span.max - 7 * n + 1;
    else if (m[2] === "month") { let mm = p.m - n + 1, yy = p.y; while (mm < 1) { mm += 12; yy--; } from = monthStart(yy, mm); }
    else from = monthStart(p.y - n + 1, 1);
    return { kind: "relative", from, to: span.max, text: m[0] };
  }
  const ordQ = { first: 1, second: 2, third: 3, fourth: 4, "1st": 1, "2nd": 2, "3rd": 3, "4th": 4 };
  m = /\bq([1-4])\b/.exec(s) || /\b(first|second|third|fourth|1st|2nd|3rd|4th)\s+quarter\b/.exec(s);
  if (m) {
    const qn = /^\d$/.test(m[1]) ? Number(m[1]) : ordQ[m[1]];
    return { kind: "quarter", quarter: qn, year: Y, yearGiven: !!year, from: monthStart(Y, qn * 3 - 2), to: monthEnd(Y, qn * 3), text: m[0], months: [qn * 3 - 2, qn * 3 - 1, qn * 3] };
  }
  m = /\b(first|second|1st|2nd)\s+half\b|\bh([12])\b/.exec(s);
  if (m) {
    const h = m[2] ? Number(m[2]) : /^(first|1st)/.test(m[1]) ? 1 : 2;
    const ms = h === 1 ? [1, 2, 3, 4, 5, 6] : [7, 8, 9, 10, 11, 12];
    return { kind: "half", year: Y, yearGiven: !!year, from: monthStart(Y, ms[0]), to: monthEnd(Y, ms[5]), text: m[0], months: ms };
  }
  m = new RegExp(`\\b${MON}\\.?\\s*(?:to|through|thru|-|–|and|till|until)\\s*${MON}\\b(?:\\s+(?:of\\s+)?((?:19|20)\\d{2}))?`).exec(s);
  if (m) {
    const a = monthNumber(m[1]), b = monthNumber(m[2]);
    const yy = m[3] ? Number(m[3]) : Y;
    if (a && b) {
      const months = [];
      for (let i = a; ; i = i === 12 ? 1 : i + 1) { months.push(i); if (i === b || months.length > 12) break; }
      return { kind: "months", year: yy, yearGiven: !!m[3] || !!year, from: monthStart(yy, a), to: monthEnd(b < a ? yy + 1 : yy, b), text: m[0], months };
    }
  }
  m = new RegExp(`\\b${MON}\\b(?:\\s+(?:of\\s+)?((?:19|20)\\d{2}))?`).exec(s);
  if (m) {
    const mm = monthNumber(m[1]);
    // "may" is also a verb: accept it only after in/for/during/of or with a year
    const verbMay = mm === 5 && m[1] === "may" && !/\b(?:in|for|during|of)\s+may\b/.test(s) && !m[2];
    if (mm && !verbMay) {
      const yy = m[2] ? Number(m[2]) : Y;
      return { kind: "month", year: yy, yearGiven: !!m[2] || !!year, from: monthStart(yy, mm), to: monthEnd(yy, mm), text: m[0], months: [mm] };
    }
  }
  if (year) return { kind: "year", year, yearGiven: true, from: ymd(year, 1, 1), to: ymd(year, 12, 31), text: yearM[0].trim() };
  return null;
}
