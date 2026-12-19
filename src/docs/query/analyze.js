// Question analysis shared by the resolver parts: tokens, intents, number/date phrases.
import { tokenize, stem, canon, STOP, CONTROL, numbersIn, wordNumber } from "./text.js";

const SUPER_MAX = /\b(most|highest|biggest|largest|top|best|maximum|max|greatest|longest|peak|costliest|priciest|slowest|heaviest|furthest|farthest)\b/;
const SUPER_MIN = /\b(least|lowest|smallest|minimum|min|fewest|cheapest|worst|shortest|bottom|fastest)\b/;

/** "at 10%", "at an interest rate of 9.5%": a change phrase without "if" (what would the EMI be at ...). */
export const AT_NUMBER = /\bat\s+(?:an?\s+|the\s+)?(?:[a-z%]+\s+){0,4}\d/;

const NOT_NAMES = new Set(("january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday " +
  "excel google sheet sheets word workbook spreadsheet pdf please thanks hello also").split(" "));

/** Capitalised words that are not the first word of the question: "revenue in the Paris region" -> ["Paris"]. */
export function properNouns(text) {
  const words = String(text ?? "").trim().split(/\s+/);
  const out = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i].replace(/['\u2019]s$/i, "").replace(/^[("'\u201c]+|[)"'\u201d.,;:?!]+$/g, "");
    if (/^[A-Z][a-z]{2,}$/.test(w) && !NOT_NAMES.has(w.toLowerCase()) && !/[.?!]$/.test(words[i - 1])) out.push(w);
  }
  return out;
}

export function analyze(question) {
  const text = String(question ?? "").trim();
  const low = text.toLowerCase();
  const tok = tokenize(text);
  const stm = tok.map(stem);
  const cn = tok.map(canon);
  const keep = (i) => !STOP.has(tok[i]) && !/^\d+(\.\d+)?$/.test(tok[i]) && tok[i] !== "%";
  const all = []; // canonical terms incl. control words (for matching labels and columns)
  const content = []; // canonical terms that should be explained by something
  for (let i = 0; i < tok.length; i++) {
    if (!keep(i)) continue;
    all.push({ i, c: cn[i], raw: tok[i] });
    if (!CONTROL.has(tok[i])) content.push({ i, c: cn[i], raw: tok[i] });
  }
  // ordinals read as digits ("first year" ~ "year 1"); a few phrases stand for a column word
  const extra = []; // synonyms of whole phrases, used for label matching only
  const ORD = { first: "1", second: "2", third: "3", fourth: "4", fifth: "5" };
  tok.forEach((w, i) => { if (ORD[w] && keep(i)) extra.push({ i, c: ORD[w], raw: w }); });
  if (/\b(over|under)(?: or |\/| and )(over|under)\b|\b(?:over|under|within) budget\b|\bover(?:spent|spend)\b|\bover (?:its|their|the) budget\b/.test(low)) extra.push({ i: -1, c: canon("variance"), raw: "variance" });
  const nums = numbersIn(text);
  const A = { text, low, tok, stm, cn, all, content, nums, allX: all.concat(extra), contentX: content.concat(extra) };

  const howMany = /\bhow many\b|\bnumber of\b|\bcount of\b|\bcount\b/.test(low);
  const topM = /\btop\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/.exec(low) || /\b(?:bottom|lowest|highest|biggest|largest|best|worst|smallest)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/.exec(low);
  const whichN = /\b(?:which|what)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+[a-z]/.exec(low);
  const nWord = (s) => (s === undefined ? null : /^\d+$/.test(s) ? Number(s) : wordNumber(s));
  A.topN = nWord(topM?.[1] ?? whichN?.[1]);
  A.which = /\b(which|what|who)\b/.test(low) && /\b(which|who)\b|\bwhat\s+(?:\w+\s+)?(?:product|region|department|supplier|item|customer|category|month|city|team|bank|employee)s?\b/.test(low);
  A.howMany = howMany;
  A.avg = /\b(average|avg|mean|typical|on average|per order|per item)\b/.test(low);
  A.median = /\bmedian\b/.test(low);
  A.sum = /\b(total|sum|overall|altogether|in all|combined|aggregate|how much|in total|across)\b/.test(low);
  A.max = SUPER_MAX.test(low);
  A.min = SUPER_MIN.test(low);
  A.single = /\b(single|individual|one-off)\b/.test(low);
  A.distinct = /\b(distinct|unique|different)\b/.test(low);
  A.share = /\b(share|proportion|percentage of|percent of|fraction)\b/.test(low);
  A.explain = /\bhow\s+(?:is|are|was|were|does|do|did)\b.*\b(calculat|comput|work|deriv|determin|decid|made|arrive|get|figur|defin|built)\w*/.test(low) || /\bformula\b|\bdepend(?:s|ent)?\s+on\b|\bwhich cells\b|\bwhat goes into\b|\bexplain\b|\bbreakdown of how\b|\bhow (?:is|are) (?:the )?[\w\s]+ (?:calculated|computed)/.test(low);
  A.whatIfMarker = /\b(what if|suppose|supposing|assuming|assume|let'?s say|say|if|instead|with)\b/.test(low) || AT_NUMBER.test(low);
  A.relative = /\b(doubled?|halved?|tripled?|twice|increase[ds]?|decrease[ds]?|raise[ds]?|reduce[ds]?|cut|drops?|dropped|rises?|rose|goes? up|goes? down)\b/.test(low);
  A.moneyWord = /\b(money|worth|much|pay|paid|spend|spent|earn|earned|brought|cost|price|afford|bill|amount|value)\b/.test(low);
  A.whatIs = /^(?:what(?:'s| is| was| are| were)|whats|show|tell me|give me|find|when|where|who)\b|\b(?:value of|number for|figure for)\b/.test(low);
  A.proper = properNouns(text);
  A.doc = /\b(document|doc|contract|policy|clause|section|paragraph|page|pdf|report says|according to|meeting|minutes|notes say|mentioned|terms|says?|states?|summari[sz]e|summary of the (?:document|report|contract))\b/.test(low);
  return A;
}

export { SUPER_MAX, SUPER_MIN };
