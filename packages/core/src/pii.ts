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
const US_SSN = /\b\d{3}(?:[-‐‑‒–—− \t\u00a0.\/]|[ \t\u00a0]*(?:\r\n|\r|\n)[ \t\u00a0]*)\d{2}(?:[-‐‑‒–—− \t\u00a0.\/]|[ \t\u00a0]*(?:\r\n|\r|\n)[ \t\u00a0]*)\d{4}\b/g;
// Keep punctuation separate from horizontal spacing so a period followed by a space ends a group.
const NUMBER_SEPARATOR = String.raw`(?:[ \t\u00a0]*(?:\r\n|\r|\n)[ \t\u00a0]*|[ \t\u00a0]+|[.‐‑‒–—−-])`;
const SLASH_CARD = /\b\d{4}(?:\/\d{4}){3}\b/g;
const NUMBER_SEPARATORS = new RegExp(NUMBER_SEPARATOR, "g");
/** ISO 13616 IBAN (15-34 alphanumeric chars and at least 10 digits). */
const IBAN = new RegExp(String.raw`\b[A-Z]{2}\d{2}(?:${NUMBER_SEPARATOR}?[A-Z0-9]{2,4}){2,7}(?:${NUMBER_SEPARATOR}?[A-Z0-9]{1,4})?\b`, "gi");
/** 13+ digit card/account numbers, with or without grouping. */
const GROUPED_LONG_DIGITS = new RegExp(String.raw`(?<![\d+])(?:\d${NUMBER_SEPARATOR}?){12,}\d(?!\d)`, "g");
const YEAR = String.raw`(?:19|20)\d{2}`;
const ISO_DATE = String.raw`${YEAR}-\d{2}-\d{2}`;
const YEAR_OR_DATE_LIST = new RegExp(String.raw`^(?:${YEAR}(?:${NUMBER_SEPARATOR}${YEAR})+|${ISO_DATE}(?:\s+${ISO_DATE})+)$`);
const YEAR_LIST = new RegExp(String.raw`\b${YEAR}(?:${NUMBER_SEPARATOR}${YEAR})+\b`, "g");

function maskIban(match: string): string {
  const compact = match.replace(NUMBER_SEPARATORS, "");
  if (compact.length < 15 || compact.length > 34) return match;
  return compact.replace(/\D/g, "").length >= 10 ? "[number]" : match;
}

function maskSlashCard(match: string): string {
  return match.split("/").every(group => /^(?:19|20)\d{2}$/.test(group)) ? match : "[number]";
}

function maskGroupedDigits(match: string): string {
  return YEAR_OR_DATE_LIST.test(match) ? match : "[number]";
}

/** The text with SSNs, IBANs, grouped card/account numbers, contact details and long digit runs replaced by labels. */
function maskContactPatterns(text: string): string {
  let t = text
    .replace(US_SSN, "[REDACTED_SSN]")
    .replace(IBAN, maskIban)
    .replace(SLASH_CARD, maskSlashCard)
    .replace(GROUPED_LONG_DIGITS, maskGroupedDigits);
  const years: string[] = [];
  t = t.replace(YEAR_LIST, match => {
    years.push(match);
    return `\uE000${years.length - 1}\uE001`;
  });
  for (const m of MASKS) t = t.replace(m.re, x => (/^[\s(]/.test(x) ? x[0] + m.label : m.label));
  return t.replace(LONG_DIGITS, "[number]").replace(/\uE000(\d+)\uE001/g, (_, i) => years[Number(i)] ?? "");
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
