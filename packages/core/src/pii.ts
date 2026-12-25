// PII masking before any third-party model call (PRD 32.14). A member's text goes to the LLM reader
// (packages/network extract.ts) with phone numbers, emails, street addresses, links, handles and any
// run of 6 or more digits replaced by a label. A 5-digit zip stays: slop.date reads distance from it.
// The masks are the leak guard's contact patterns (guard.ts CONTACT_PATTERNS), the same ones the
// observatory's console scrubber starts from (apps/observatory/src/scrub.ts, which adds its own).
import { CONTACT_PATTERNS, contactVariants, findLeaks, percentDecode } from "./guard.ts";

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

// A percent-encoded contact ("sam%40gmail%2Ecom", "212%2D555%2D0102", "%40samlee")
// reads as the contact it encodes, so the masks below take it whole instead of
// cutting it at the first plain label ("sam%[link]"). A run decodes only when the
// decoded run itself holds a contact, an app label, an "@" or a digit group, so
// ordinary percent text ("discount%20code", "room%20412", "save 25%25") keeps its
// spelling.
function percentDecodedContacts(text: string): string {
  return text.replace(/\S*%[0-9a-fA-F]{2}\S*/g, run => {
    const decoded = percentDecode(run);
    if (decoded === run) return run;
    const digitGroup = /^\+?[\d\s().\-]+$/.test(decoded);
    const appLabel = /^(?:ig|insta|instagram|snap|snapchat|tiktok|twitter|telegram|whatsapp|discord|venmo|cashapp|kik|signal)[:=]$/i.test(decoded);
    return decoded.includes("@") || digitGroup || appLabel || findLeaks(decoded).some(r => r.startsWith("contact:")) ? decoded : run;
  });
}

/** The text with SSNs, IBANs, grouped card/account numbers, contact details and long digit runs replaced by labels. */
function maskContactPatterns(text: string): string {
  let t = percentDecodedContacts(text)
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
