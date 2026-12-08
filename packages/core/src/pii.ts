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
/** 9-digit hyphenated US Social Security Number (e.g. 123-45-6789). */
const US_SSN = /\b\d{3}[-‐‑‒–—−]\d{2}[-‐‑‒–—−]\d{4}\b/g;
/** ISO 13616 IBAN (15-34 alphanumeric chars, at least 10 digits, optional space/dash grouping). */
const IBAN = /\b[A-Z]{2}\d{2}(?:[ \-‐‑‒–—−]?[A-Z0-9]{2,4}){2,7}(?:[ \-‐‑‒–—−]?[A-Z0-9]{1,4})?\b/gi;
/** 13+ digit space- or dash-grouped card/account numbers (excludes year lists and ISO date lists). */
const GROUPED_LONG_DIGITS = /(?<![\d+])(?:\d[ \-‐‑‒–—−]?){12,}\d(?!\d)/g;
const YEAR_OR_DATE_LIST = /^(?:(?:19|20)\d{2}(?:[ \-‐‑‒–—−]+(?:19|20)\d{2})+|(?:19|20)\d{2}-\d{2}-\d{2}(?:\s+(?:19|20)\d{2}-\d{2}-\d{2})+)$/;

function maskIban(match: string): string {
  const compact = match.replace(/[ \-‐‑‒–—−]/g, "");
  if (compact.length < 15 || compact.length > 34) return match;
  return compact.replace(/\D/g, "").length >= 10 ? "[number]" : match;
}

function maskGroupedDigits(match: string): string {
  return YEAR_OR_DATE_LIST.test(match) ? match : "[number]";
}

/** The text with SSNs, IBANs, grouped card/account numbers, contact details and long digit runs replaced by labels. */
function maskContactPatterns(text: string): string {
  let t = text
    .replace(US_SSN, "[REDACTED_SSN]")
    .replace(IBAN, maskIban)
    .replace(GROUPED_LONG_DIGITS, maskGroupedDigits);
  for (const m of MASKS) t = t.replace(m.re, x => (/^[\s(]/.test(x) ? x[0] + m.label : m.label));
  return t.replace(LONG_DIGITS, "[number]");
}

const contactRemains = (text: string) => findLeaks(text).some(reason => reason === "too_long" || reason.startsWith("contact:"));

export function maskPii(text: string): string {
  const masked = maskContactPatterns(text ?? "");
  if (!contactRemains(masked)) return masked;
  for (const variant of contactVariants(masked)) {
    const cleaned = maskContactPatterns(variant);
    if (!contactRemains(cleaned)) return cleaned;
  }
  return "[message withheld: contact details]";
}
