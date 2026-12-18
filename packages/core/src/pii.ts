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
  const masked = maskContactPatterns(maskPunctuationGrouped(text ?? ""));
  if (!contactRemains(masked)) return masked;
  for (const variant of contactVariants(masked)) {
    const cleaned = maskContactPatterns(variant);
    if (!contactRemains(cleaned)) return cleaned;
  }
  return "[message withheld: contact details]";
}

/** Groupings pasted from a CSV row, a table or a spreadsheet separate the same SSN, card/account
 * number or IBAN with commas, slashes, underscores, colons, semicolons or padded dashes
 * ("123/45/6789", "4111,1111,1111,1111", "DE89_3704_0044_0532_0130_00", "123 - 45 - 6789").
 * The contact patterns above only cover space, dot, dash and line-break separators, so those
 * forms reached the model whole (underscore groupings were only partly masked as a phone-shaped
 * prefix, leaking the trailing digits). Mask them first, with the same labels; a period followed
 * by a space still ends a group, and year/date lists stay readable. */
const GROUP_SEPARATOR = String.raw`(?:[ \t\u00a0]*(?:\r\n|\r|\n)[ \t\u00a0]*|[ \t\u00a0]*[-\u2010-\u2014\u2212,/_:;][ \t\u00a0]*|[ \t\u00a0]+|[.])`;
const GROUP_SEPARATORS = new RegExp(GROUP_SEPARATOR, "g");
const GROUPED_SSN = new RegExp(String.raw`\b\d{3}${GROUP_SEPARATOR}\d{2}${GROUP_SEPARATOR}\d{4}\b`, "g");
/** Inside an IBAN only the punctuation separators count: a bare space or dot ends it, so the
 * short word after an IBAN ("..._00 here") is not swallowed as a final group. */
const IBAN_SEPARATOR = String.raw`(?:[ \t\u00a0]*[-\u2010-\u2014\u2212,/_:;][ \t\u00a0]*)`;
const GROUPED_IBAN = new RegExp(String.raw`\b[A-Z]{2}\d{2}(?:${IBAN_SEPARATOR}?[A-Z0-9]{2,4}){2,7}(?:${IBAN_SEPARATOR}?[A-Z0-9]{1,4})?\b`, "gi");
const IBAN_TRAILING_WORD = new RegExp(String.raw`^(.*?)(${IBAN_SEPARATOR}|[ \t\u00a0]+)([A-Za-z]{1,4})$`);
const GROUPED_DIGITS = new RegExp(String.raw`(?<![\d+])(?:\d${GROUP_SEPARATOR}?){12,}\d(?!\d)`, "g");
const GROUPED_YEAR = String.raw`(?:19|20)\d{2}`;
const GROUPED_DATE = String.raw`${GROUPED_YEAR}[-/]\d{2}[-/]\d{2}`;
const GROUPED_YEAR_OR_DATE_LIST = new RegExp(
  String.raw`^(?:${GROUPED_YEAR}(?:${GROUP_SEPARATOR}${GROUPED_YEAR})+|${GROUPED_DATE}(?:[,\s]+${GROUPED_DATE})+)$`,
);

function maskPunctuationGrouped(text: string): string {
  return text
    .replace(GROUPED_SSN, "[REDACTED_SSN]")
    .replace(GROUPED_IBAN, match => {
      const isIban = (compact: string) =>
        compact.length >= 15 && compact.length <= 34 && compact.replace(/\D/g, "").length >= 10;
      // "..._00, here": a separator plus a short letters-only word after a complete IBAN is
      // prose, not a final group — mask the IBAN and keep the word.
      const tail = match.match(IBAN_TRAILING_WORD);
      if (tail && isIban(tail[1].replace(GROUP_SEPARATORS, ""))) return `[number]${tail[2]}${tail[3]}`;
      return isIban(match.replace(GROUP_SEPARATORS, "")) ? "[number]" : match;
    })
    .replace(GROUPED_DIGITS, match => (GROUPED_YEAR_OR_DATE_LIST.test(match) ? match : "[number]"));
}
