// PII scrubbing for real-world mode (PRD 35.1: PII-scrubbed views by default, explicit reveal).
// Names become "First L.", contact details in free text are masked, and agent-private or sensitive
// facets are withheld. OBSERVATORY_REVEAL_PII=1 turns scrubbing off (local, dev databases only).
// The masks are the leak guard's contact patterns (core guard.ts) plus what a staff screen must not
// show although the guard does not stop it in a member's own words: card numbers, US social security
// numbers, phone numbers spelled out in words, and handles named with their app ("insta: maya.r").
import { CONTACT_PATTERNS, plainWithMap, type Facet } from "@thenetwork/core";

const MASK_LABEL: Record<string, string> = { email_spelled: "email", street_address: "address", url: "link" };

const NUM_WORD = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|\\d{1,4})";
/** A run of number words and digit groups is a phone when it holds 7 or more digits and at least one word. */
const spelledPhone = (run: string) => {
  const parts = run.split(/[\s,.\-]+/).filter(Boolean);
  const digits = parts.reduce((n, p) => n + (/^\d+$/.test(p) ? p.length : 1), 0);
  return digits >= 7 && parts.some(p => !/^\d+$/.test(p));
};
const APPS = "(?:ig|insta|instagram|snap|snapchat|tiktok|twitter|telegram|whatsapp|discord|venmo|cashapp|cash app|kik|signal)";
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


/**
 * The same masks matched on the leak guard's folded text (core guard.ts
 * plainWithMap: NFKC, diacritics dropped, homoglyphs mapped to a Latin
 * skeleton), with spans mapped back so the original text is masked as
 * written. The guard reads "s\u0430m@gm\u0430il.com" (Cyrillic \u0430) as an email, so
 * the staff console must mask it too; matched on the raw string alone it
 * was shown whole or in leaking fragments ("sa[handle]\u0430[link]").
 * EXTRA masks keep their priority over the guard masks, as below.
 */
function foldedSweep(t: string): string {
  const { text: f, start, end } = plainWithMap(t);
  if (f === t) return t;
  const at = (idx: number) => (idx >= f.length ? t.length : start[idx]!);
  const upto = (idx: number) => (idx <= 0 ? 0 : end[idx - 1]!);
  const spans: { start: number; keepEnd: number; end: number; label: string }[] = [];
  for (const m of EXTRA) {
    for (const match of f.matchAll(m.re)) {
      if (m.when && !m.when(match[0])) continue;
      const keepLen = m.keep && typeof match[1] === "string" ? match[1].length : 0;
      spans.push({ start: at(match.index), keepEnd: at(match.index + keepLen), end: upto(match.index + match[0].length), label: m.label });
    }
  }
  for (const { re, label } of OVERLAPPING_MASKS) {
    for (const match of f.matchAll(re)) {
      const adj = /^[\s(]/.test(match[0]) ? 1 : 0;
      spans.push({ start: at(match.index + adj), keepEnd: at(match.index + adj), end: upto(match.index + match[0].length), label });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  let result = "";
  let cur = 0;
  for (const span of spans) {
    if (span.start >= cur) result += t.slice(cur, span.start) + t.slice(span.start, span.keepEnd) + span.label;
    cur = Math.max(cur, span.end);
  }
  return result + t.slice(cur);
}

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
  t = foldedSweep(t);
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
