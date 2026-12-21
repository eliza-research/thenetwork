// PII scrubbing for real-world mode (PRD 35.1: PII-scrubbed views by default, explicit reveal).
// Names become "First L.", contact details in free text are masked, and agent-private or sensitive
// facets are withheld. OBSERVATORY_REVEAL_PII=1 turns scrubbing off (local, dev databases only).
// The masks are the leak guard's contact patterns (core guard.ts) plus what a staff screen must not
// show although the guard does not stop it in a member's own words: card numbers, US social security
// numbers, phone numbers spelled out in words, and handles named with their app ("insta: maya.r").
import { CONTACT_PATTERNS, type Facet } from "@thenetwork/core";

const MASK_LABEL: Record<string, string> = { email_spelled: "email", street_address: "address", url: "link" };

const NUM_WORD = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|\\d{1,4})";
/** A run of number words and digit groups is a phone when it holds 7 or more digits and at least one word. */
const spelledPhone = (run: string) => {
  const parts = run.split(/[\s,.\-]+/).filter(Boolean);
  const digits = parts.reduce((n, p) => n + (/^\d+$/.test(p) ? p.length : 1), 0);
  return digits >= 7 && parts.some(p => !/^\d+$/.test(p));
};
const APPS = "(?:ig|insta|instagram|snap|snapchat|tiktok|twitter|telegram|whatsapp|discord|venmo|cashapp|cash app|kik|signal)";
// An emoji or other non-ASCII symbol used as a separator in raw text ("ig💔samlee_nyc",
// "example💔com"): non-ASCII, not a letter, number, mark or space, with variation selectors
// and joiners allowed to ride along (raw text is not folded the way the guard folds it).
const EMOJI_SEP = "(?:[^\\x00-\\x7F\\p{L}\\p{N}\\s\\p{M}]|[\\u200d\\ufe0f])";
// TLDs an emoji separator may stand in for; ordinary-word TLDs ("me", "world", "chat") are
// left out, matching the guard, so emoji prose ("i💔you", "hello💔world") stays whole.
const EMOJI_DOT_TLDS = "(?:com|net|org|io|xyz|biz|info|co|app|dev|gg|link|site|online|vip|icu|click|onion|ai|gov|edu|mil|int|tech|email|mail|vercel|netlify|substack|ca|uk|de|fr|es|nl|eu|au|mx|br|jp|ru|cn|kr|tw|hk|sg|pl|cz|ua|tr|il|ae|ch|nz|se|dk|pt|gr|ie|fi|xn--[a-z0-9-]{1,59})";
const notYearList = (match: string) => !match.split(/[^\d]+/).filter(Boolean).every(g => /^(?:19|20)\d\d$/.test(g));
/** Console-only masks, run before the guard's (a card number would otherwise be cut into a phone and a digit). */
const EXTRA: { re: RegExp; label: string; keep?: boolean; when?: (match: string) => boolean }[] = [
  // Defanged addresses the leak guard reads through contactVariants: "sam[@]gmail.com",
  // "sam[at]gmail[dot]com", "sam-at-gmail-dot-com", "sam-at-gmail".
  { re: /\b[a-z0-9._%+-]{1,64}\s{0,3}[[({<]\s{0,3}(?:@|at)\s{0,3}[\])}>]\s{0,3}[a-z0-9-]+(?:\s{0,3}(?:\.|[[({<]\s{0,3}(?:\.|dot)\s{0,3}[\])}>])\s{0,3}[a-z0-9-]+)+\b/gi, label: "[email]" },
  { re: /\b[a-z0-9._%+-]+[-~/+]at[-~/+](?:[a-z0-9-]+(?:[-~/+]dot[-~/+][a-z]{2,})+|gmail|googlemail|yahoo|ymail|hotmail|outlook|icloud|protonmail|proton|aol|gmx|yandex|fastmail)\b/gi, label: "[email]" },
  // A bracket-dot domain: "example[.]com/x".
  { re: /\b[a-z0-9-]+\s{0,3}[[({<]\s{0,3}(?:\.|dot)\s{0,3}[\])}>]\s{0,3}[a-z]{2,}(?:\/\S*)?/gi, label: "[link]" },
  // A phone grouped with middle dots: "212·555·0102", "555·0102".
  { re: /\b(?:\+?\d{1,3}[·•・])?\d{3}[·•・](?:\d{3}[·•・])?\d{4}\b/g, label: "[phone]" },
  // Number words and digit groups in a row that hold 7 or more digits: "five five five, oh one two three", "212 five five five 0114".
  { re: new RegExp(`\\b${NUM_WORD}(?:[\\s,.\\-]+${NUM_WORD}){2,}\\b`, "gi"), label: "[phone]", when: spelledPhone },
  // "insta: maya.rose", "venmo: maya-rose", "snap = mayaxo": the app, a colon, the handle, hyphens included.
  { re: new RegExp(`(\\b${APPS}\\s*[:=]\\s*)[@$]?(?:[a-z0-9_.]{2,}(?:-[a-z0-9_.]+)+|[a-z0-9_.]{3,})`, "gi"), label: "[handle]", keep: true },
  // "my insta is maya.rose", "add me on snap mayaxo", "my cash app is $maya-rose".
  { re: new RegExp(`(\\b(?:my|on)\\s+${APPS}\\s+(?:is\\s+|at\\s+|as\\s+)?)[@$]?(?!\\[)(?:[a-z0-9_.]{2,}(?:-[a-z0-9_.]+)+|[a-z0-9_.]{3,})`, "gi"), label: "[handle]", keep: true },
  // A phone grouped with letters: "212a555a0102", "+44a7911a123456", digitwise with one
  // repeated letter "2a1a2a5a5a5a0a1a0a2". A year list ("2020a2021a2022") stays whole.
  { re: /(?<![\d+])(?:\+\d{1,3}\s*[a-z]\s*)?\d{3,4}\s*[a-z]\s*(?:\d{3,4}\s*[a-z]\s*)?\d{4,6}\b/gi, label: "[phone]", when: notYearList },
  { re: /\b\d([a-z])(?:\d\1){5,19}\d\b/gi, label: "[phone]" },
  // An email or domain whose dot is an emoji or other non-ASCII symbol: "sam@gmail💔com",
  // "example💔com", "sub💔example💔com".
  { re: new RegExp(`\\b[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:[ \\t]{0,3}${EMOJI_SEP}{1,12}[ \\t]{0,3}[a-z0-9-]+)*[ \\t]{0,3}${EMOJI_SEP}{1,12}[ \\t]{0,3}[a-z]{2,24}\\b`, "giu"), label: "[email]" },
  { re: new RegExp(`\\b[a-z0-9-]+(?:[ \\t]{0,3}${EMOJI_SEP}{1,12}[ \\t]{0,3}[a-z0-9-]+)*[ \\t]{0,3}${EMOJI_SEP}{1,12}[ \\t]{0,3}${EMOJI_DOT_TLDS}\\b(?:\\/\\S*)?`, "giu"), label: "[link]" },
  // An app label separated from its handle by an emoji or symbol: "ig💔samlee_nyc".
  { re: new RegExp(`(\\b${APPS}[ \\t]{0,3}(?:${EMOJI_SEP}{1,12}[ \\t]{0,3}){1,4})[@$]?(?:[a-z0-9_.]{2,}(?:-[a-z0-9_.]+)+|[a-z0-9_.]{3,})`, "giu"), label: "[handle]", keep: true },
];
/** The leak guard's contact patterns (core guard.ts), made global and case-blind for masking. */
const MASKS = CONTACT_PATTERNS.map(({ name, re }) => ({ re: new RegExp(re.source, "gi"), label: `[${MASK_LABEL[name] ?? name}]` }));
const CANARY_REF = /\(ref [^)]+\)/g;

const SEPARATOR = "(?:[ \\t\\u00a0]*(?:[-.]|\\r\\n?|\\n)[ \\t\\u00a0]*|[ \\t\\u00a0]+)";
const OVERLAPPING_MASKS = [
  { re: new RegExp("\\b(?:\\d" + SEPARATOR + "?){12,18}\\d\\b|\\b\\d{4}(?:\\.\\d{4}){2}\\b", "g"), label: "[card]" },
  { re: new RegExp("\\b\\d{3}" + SEPARATOR + "\\d{2}" + SEPARATOR + "\\d{4}\\b", "g"), label: "[ssn]" },
  ...MASKS,
];

/** "Maya Rose Chen" -> "Maya C.". No name (a declined member, a missing row): "Unnamed member" (audit observatory-23). */
export function displayName(name: string | null | undefined, reveal: boolean): string {
  const n = typeof name === "string" ? name.trim() : "";
  if (!n) return "Unnamed member";
  if (reveal) return n;
  const [first, ...rest] = n.split(/\s+/);
  const last = rest[rest.length - 1];
  // The stored name is member-supplied and only length-checked at join, so the
  // first token can itself be a contact detail ("maya@example.com Smith").
  // Scrub it like any other free text before showing it unrevealed.
  const shown = scrubText(first!, false);
  return last ? `${shown} ${last[0]!.toUpperCase()}.` : shown;
}

export function scrubText(text: string, reveal: boolean): string {
  if (reveal) return text;
  // Canary refs first: their ids can look like handles or phone numbers.
  let t = (text ?? "").replace(CANARY_REF, "(ref [private])");
  for (const m of EXTRA) t = t.replace(m.re, (x: string, keep?: unknown) => (m.when && !m.when(x) ? x : m.keep && typeof keep === "string" ? keep + m.label : m.label));
  const spans = OVERLAPPING_MASKS.flatMap(({ re, label }) => Array.from(t.matchAll(re), match => ({
    start: match.index + (/^[\s(]/.test(match[0]) ? 1 : 0),
    end: match.index + match[0].length,
    label,
  })));
  spans.sort((a, b) => a.start - b.start);
  let result = "";
  let end = 0;
  for (const span of spans) {
    if (span.start >= end) result += t.slice(end, span.start) + span.label;
    end = Math.max(end, span.end);
  }
  return result + t.slice(end);
}

export function scrubFacet(f: Facet, reveal: boolean): Facet {
  if (reveal) return f;
  if (f.scope === "agent_private" || f.sensitive) return { ...f, value: "[private · agent only]", tags: [] };
  return { ...f, value: scrubText(f.value, false) };
}
