// PII masking before any third-party model call (PRD 32.14). A member's text goes to the LLM reader
// (packages/network extract.ts) with phone numbers, emails, street addresses, links, handles and any
// run of 6 or more digits replaced by a label. A 5-digit zip stays: slop.date reads distance from it.
// The masks are the leak guard's contact patterns (guard.ts CONTACT_PATTERNS), the same ones the
// observatory's console scrubber starts from (apps/observatory/src/scrub.ts, which adds its own).
import { CONTACT_PATTERNS, contactVariants, findLeaks } from "./guard.ts";

const LABEL: Record<string, string> = { email_spelled: "email", street_address: "address", url: "link" };
const MASKS = CONTACT_PATTERNS.map(({ name, re }) => ({ re: new RegExp(re.source, "gi"), label: `[${LABEL[name] ?? name}]` }));
/** Six or more digits in a row (account, card and order numbers); a 5-digit zip is not touched. */
const LONG_DIGITS = /\d{6,}/g;
/** 9-digit US Social Security Number in 3-2-4 groups (e.g. 123-45-6789, 123 45 6789, 123.45.6789,
 * or one group per line: member text is multiline, and a line break separates groups like a space). */
const US_SSN = /\b\d{3}(?:[-‐‑‒–—− \t\u00a0.]|[ \t\u00a0]*(?:\r\n|\r|\n)[ \t\u00a0]*)\d{2}(?:[-‐‑‒–—− \t\u00a0.]|[ \t\u00a0]*(?:\r\n|\r|\n)[ \t\u00a0]*)\d{4}\b/g;
// Keep punctuation separate from horizontal spacing so a period followed by a space ends a group.
const NUMBER_SEPARATOR = String.raw`(?:[ \t\u00a0]*(?:\r\n|\r|\n)[ \t\u00a0]*|[ \t\u00a0]+|[.‐‑‒–—−-])`;
const NUMBER_SEPARATORS = new RegExp(NUMBER_SEPARATOR, "g");
/** ISO 13616 IBAN (15-34 alphanumeric chars and at least 10 digits). */
const IBAN = new RegExp(String.raw`\b[A-Z]{2}\d{2}(?:${NUMBER_SEPARATOR}?[A-Z0-9]{2,4}){2,7}(?:${NUMBER_SEPARATOR}?[A-Z0-9]{1,4})?\b`, "gi");
/** 13+ digit card/account numbers, with or without grouping. */
const GROUPED_LONG_DIGITS = new RegExp(String.raw`(?<![\d+])(?:\d${NUMBER_SEPARATOR}?){12,}\d(?!\d)`, "g");
const YEAR = String.raw`(?:19|20)\d{2}`;
const ISO_DATE = String.raw`${YEAR}-\d{2}-\d{2}`;
const YEAR_OR_DATE_LIST = new RegExp(String.raw`^(?:${YEAR}(?:${NUMBER_SEPARATOR}${YEAR})+|${ISO_DATE}(?:\s+${ISO_DATE})+)$`);

function maskIban(match: string): string {
  const compact = match.replace(NUMBER_SEPARATORS, "");
  if (compact.length < 15 || compact.length > 34) return match;
  return compact.replace(/\D/g, "").length >= 10 ? "[number]" : match;
}

function maskGroupedDigits(match: string): string {
  return YEAR_OR_DATE_LIST.test(match) ? match : "[number]";
}

/** The text with SSNs, IBANs, grouped card/account numbers, contact details and long digit runs replaced by labels. */
// Separator spellings the guard reads through contactVariants, normalised before the masks
// so the whole contact detail is masked instead of only its plain parts: a phone grouped
// with letters ("212a555a0102", digitwise "2a1a2a5a5a5a0a1a0a2"), a domain dot or app-label
// separator written as an emoji or other non-ASCII symbol ("example💔com", "ig💔samlee_nyc").
// Ordinary-word TLDs are left out, matching the guard, so emoji prose stays as written.
const PII_EMOJI_SEP = "[^\\x00-\\x7F\\p{L}\\p{N}\\s\\p{M}]";
const PII_EMOJI_DOT_TLDS = "com|net|org|io|xyz|biz|info|co|app|dev|gg|link|site|online|vip|icu|click|onion|ai|gov|edu|mil|int|tech|email|mail|vercel|netlify|substack|ca|uk|de|fr|es|nl|eu|au|mx|br|jp|ru|cn|kr|tw|hk|sg|pl|cz|ua|tr|il|ae|ch|nz|se|dk|pt|gr|ie|fi|xn--[a-z0-9-]{1,59}";
function normalizeSeparators(text: string): string {
  let t = text
    .replace(/(?<=\+\d{1,3})[ \t]?[a-z][ \t]?(?=\d{2})/gi, "-")
    .replace(/(?<=\d{2})[ \t]?([a-z])\1?[ \t]?(?=\d{2})/gi, "-")
    .replace(/(?<!\d)\d(?:[a-z]\d){6,20}(?!\d)/gi, m => {
      const letters = m.replace(/\d/g, "").toLowerCase();
      return [...letters].every(c => c === letters[0]) ? m.replace(/[a-z]/gi, "-") : m;
    });
  const dot = new RegExp(`(?<=[a-z0-9])[ \\t]{0,3}(?:${PII_EMOJI_SEP}{1,12}[ \\t]{0,3}){1,4}(?=(?:${PII_EMOJI_DOT_TLDS})\\b)`, "giu");
  const chain = new RegExp(`(?<=[a-z0-9])[ \\t]{0,3}(?:${PII_EMOJI_SEP}{1,12}[ \\t]{0,3}){1,4}(?=[a-z0-9-]{1,63}\\.(?:${PII_EMOJI_DOT_TLDS})\\b)`, "giu");
  t = t.replace(dot, ".");
  for (let i = 0; i < 3; i++) t = t.replace(chain, ".");
  return t.replace(new RegExp(`\\b(ig|insta|instagram|snap|snapchat|tiktok|twitter|telegram|tg|whatsapp|signal|discord|venmo|cashapp|cash app|kik|threads|bluesky|bsky|linkedin|fb|facebook|wechat|line id|handle|username|user name|screen name|gamertag)[ \\t]{0,3}(?:${PII_EMOJI_SEP}{1,12}[ \\t]{0,3}){1,4}(?=@?[a-z0-9_])`, "giu"), "$1: ");
}

function maskContactPatterns(text: string): string {
  let t = normalizeSeparators(text)
    .replace(US_SSN, "[REDACTED_SSN]")
    .replace(IBAN, maskIban)
    .replace(GROUPED_LONG_DIGITS, maskGroupedDigits);
  for (const m of MASKS) t = t.replace(m.re, x => (/^[\s(]/.test(x) ? x[0] + m.label : m.label));
  return t.replace(LONG_DIGITS, "[number]");
}

const contactRemains = (leaks: readonly string[]) => leaks.some(reason => reason === "too_long" || reason.startsWith("contact:"));

function guardMasked(masked: string, leaks: readonly string[]): string {
  if (!contactRemains(leaks)) return masked;
  for (const variant of contactVariants(masked)) {
    const cleaned = maskContactPatterns(variant);
    if (!contactRemains(findLeaks(cleaned))) return cleaned;
  }
  return "[message withheld: contact details]";
}

export function maskPii(text: string): string {
  const masked = maskContactPatterns(text ?? "");
  return guardMasked(masked, findLeaks(masked));
}

function scrubTraceText(text: string): { value: string; leakDetected: boolean } {
  const leaks = findLeaks(text);
  const masked = maskContactPatterns(text);
  return { value: guardMasked(masked, text === masked ? leaks : findLeaks(masked)), leakDetected: leaks.length > 0 };
}

const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "password",
  "secret",
  "token",
  "apikey",
  "api_key",
  "access_token",
  "refresh_token",
  "phone",
  "e164",
  "email",
  "birth_date",
  "birthdate",
  "ssn",
]);

export function scrubTrajectoryValue(value: unknown, depth = 0): { value: unknown; leakDetected: boolean } {
  if (depth > 8) return { value: "[truncated]", leakDetected: false };
  if (typeof value === "string") return scrubTraceText(value);
  if (Array.isArray(value)) {
    let leakDetected = false;
    const out = value.map(item => {
      const cleaned = scrubTrajectoryValue(item, depth + 1);
      if (cleaned.leakDetected) leakDetected = true;
      return cleaned.value;
    });
    return { value: out, leakDetected };
  }
  if (value !== null && typeof value === "object") {
    let leakDetected = false;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) {
        out[key] = "[redacted]";
        leakDetected = true;
        continue;
      }
      const cleaned = scrubTrajectoryValue(entry, depth + 1);
      if (cleaned.leakDetected) leakDetected = true;
      out[key] = cleaned.value;
    }
    return { value: out, leakDetected };
  }
  return { value, leakDetected: false };
}
