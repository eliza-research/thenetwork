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
const PII_GLYPH_SEP = "(?:[^\\x00-\\x7F\\p{L}\\p{N}\\s\\p{M}]|[\\u200d\\ufe0f])";
const PII_PROVIDERS = "gmail|googlemail|yahoo|ymail|hotmail|outlook|icloud|protonmail|proton|aol|gmx|yandex|fastmail";

/** The guard's remaining separator readings, so each detail masks whole in the primary
 * pass: two-or-three-letter and varying-letter digitwise phone groups and backslash
 * groups read as dashes ("212ab555ab0102", "2a1b2c5d5e5f0g1h0i2", "212\\555\\0102"),
 * and an emoji or symbol before a provider or domain reads as "@" ("sam💔gmail"). */
function normalizeGlyphSeparators(text: string): string {
  const wordSep = (m: string, pre: string, letters: string, post: string) =>
    pre && post && /^(?:on|at|in|to|of|or|by|an|and|the|for)$/i.test(letters) ? m : "-";
  const t = text
    .replace(/(?<=\+\d{1,3})([ \t]?)([a-z]{2,3})([ \t]?)(?=\d{2})/gi, wordSep)
    .replace(/(?<=\d{2})([ \t]?)([a-z]{2,3})([ \t]?)(?=\d{2})/gi, wordSep)
    .replace(/(?<!\d)\d(?:[a-z]\d){6,20}(?!\d)/gi, m => m.replace(/[a-z]/gi, "-"))
    .replace(/(?<=\d)[ \t]*\\[ \t]*(?=\d)/g, "-");
  return t
    .replace(new RegExp(`(?<=[a-z0-9._%+-])[ \\t]{0,3}(?:${PII_GLYPH_SEP}{1,12}[ \\t]{0,3}){1,4}(?=(?:${PII_PROVIDERS})\\b|[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,8}\\.[a-z]{2,24}(?![a-z]))`, "giu"), "@")
    .replace(new RegExp(`(?<=@)[ \\t]{0,3}(?:${PII_GLYPH_SEP}{1,12}[ \\t]{0,3}){1,4}(?=[a-z0-9_])`, "giu"), "")
    .replace(new RegExp(`\\b(dm|hmu)[ \\t]{0,3}(?:${PII_GLYPH_SEP}{1,12}[ \\t]{0,3}){1,4}(?=@?[a-z][a-z0-9_.]*[_.0-9#][a-z0-9_.#]*)`, "giu"), "$1 @");
}

function maskContactPatterns(text: string): string {
  let t = normalizeGlyphSeparators(text)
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
