// PII masking before any third-party model call (PRD 32.14). A member's text goes to the LLM reader
// (packages/network extract.ts) with phone numbers, emails, street addresses, links, handles and any
// run of 6 or more digits replaced by a label. A 5-digit zip stays: slop.date reads distance from it.
// The masks are the leak guard's contact patterns (guard.ts CONTACT_PATTERNS), the same ones the
// observatory's console scrubber starts from (apps/observatory/src/scrub.ts, which adds its own).
import { CONTACT_PATTERNS, contactVariants, findLeaks, isPhone } from "./guard.ts";

const LABEL: Record<string, string> = { email_spelled: "email", street_address: "address", url: "link" };
const MASKS = CONTACT_PATTERNS.map(({ name, re }) => ({ name, re: new RegExp(re.source, "gi"), label: `[${LABEL[name] ?? name}]` }));
/** Six or more digits in a row (account, card and order numbers); a 5-digit zip is not touched. */
const LONG_DIGITS = /\d{6,}/g;
/** 9-digit hyphenated US Social Security Number (e.g. 123-45-6789). */
const US_SSN = /\b\d{3}[-‐‑‒–—−]\d{2}[-‐‑‒–—−]\d{4}\b/g;

/** The text with SSNs, contact details and long digit runs replaced by labels. */
function maskContactPatterns(text: string): string {
  let t = text.replace(US_SSN, "[REDACTED_SSN]");
  for (const m of MASKS) {
    const pattern = new RegExp(m.re.source, "gi");
    let out = "";
    let last = 0;
    for (const match of t.matchAll(pattern)) {
      const value = match[0];
      const at = match.index ?? 0;
      out += t.slice(last, at);
      out += m.name === "phone" && !isPhone(t, match) ? value : (/^[\s(]/.test(value) ? value[0] + m.label : m.label);
      last = at + value.length;
    }
    t = out + t.slice(last);
  }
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
