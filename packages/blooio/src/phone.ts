// One place to normalize recipient addresses (audit P1-11). Every key the queue, consent ledger, caps and
// line-safety maps use goes through `normalizeAddress`, so "+1 (555) 123-4567", "15551234567" and
// "+15551234567" are the same person.
//
// Rules:
//  - Phone numbers become E.164. A bare 10-digit number is treated as NANP (+1), as is 11 digits starting with 1.
//  - Apple ID emails are trimmed and lowercased.
//  - `chat:<id>` group/chat targets are kept verbatim (ids are case-sensitive).
//  - Anything else is trimmed and lowercased so it still compares consistently.

const E164 = /^\+[1-9]\d{7,14}$/;
/** A `+` is only the international prefix when it is the single first character. */
const misplacedPlus = (s: string) => s.includes("+") && !/^\+[^+]*$/.test(s);

/** E.164 form of a phone number, or null if `raw` is not a plausible phone number. */
export function toE164(raw: string): string | null {
  const s = raw.normalize("NFKC").trim();
  if (!s || s.includes("@") || /^chat:/i.test(s)) return null;
  if (/[^\d\s+().\-]/.test(s)) return null; // letters or other symbols: not a phone number
  if (misplacedPlus(s)) return null; // "212+5550101" is not a spelling of +12125550101
  const plus = s.startsWith("+") || s.startsWith("00");
  // Countries whose domestic trunk prefix is 0 write it parenthesised after the country code
  // ("+49 (0)30 ..."); that 0 is not part of the international number. Italy (+39) is absent on
  // purpose: its leading 0 is significant, as is any 0 after +1.
  const body = s.replace(/^(\+|00)(\s*(?:353|355|358|359|373|374|380|381|382|383|385|386|387|389|421|880|886|971|972|977|27|31|32|33|40|41|43|44|46|48|49|61|62|63|64|66|81|82|84|86|90|91|92|94|98)\s*)\(\s*0\s*\)(?=[\s.-]*[1-9])/, "$1$2");
  let digits = body.replace(/\D/g, "");
  if (s.startsWith("00")) digits = digits.slice(2);
  if (!digits) return null;
  let out: string;
  if (plus) out = `+${digits}`;
  else if (digits.length === 10) out = `+1${digits}`;
  else if (digits.length === 11 && digits.startsWith("1")) out = `+${digits}`;
  else out = `+${digits}`;
  return E164.test(out) ? out : null;
}

export function isE164(s: string): boolean {
  return E164.test(s);
}

/** Canonical key for any recipient address (phone, email, or chat:<id>). */
export function normalizeAddress(raw: string): string {
  const s = raw.normalize("NFKC").trim();
  if (/^chat:/i.test(s)) return `chat:${s.slice(5).trim()}`;
  if (s.includes("@")) return s.toLowerCase();
  const e164 = toE164(s);
  if (e164) return e164;
  // A misplaced `+` must not fall through to the digit-stripping below and key as a real number.
  if (misplacedPlus(s)) return s.toLowerCase();
  // Not a valid E.164 number (e.g. a short test number): still strip formatting so variants compare equal.
  if (/^[\d\s+().\-]+$/.test(s)) {
    const digits = s.replace(/\D/g, "");
    return digits ? `+${digits}` : s;
  }
  return s.toLowerCase();
}
