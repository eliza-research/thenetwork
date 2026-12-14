import { LeakGuard, type LeakCheckOptions, type LeakGuardOptions } from "./guard.ts";

export const CALENDAR_ICS_PATH_PREFIX = "/cal/";
export const CALENDAR_DEFAULT_DURATION_MS = 90 * 60_000;

const TEXT_ENCODER = new TextEncoder();
const INTERNAL_ID_RE = /\b(?:(?:mem|opp|act|rcp|grt|prp|dcr|vv|ma|rsvp|ep|plan|ntf|mcp|grant|ntwa|ntwr|ntwc|ntws|ven|ext|mm|tkt|inb|pfr|pfc|tag|lst|iso|xrec|gig|ex)_[a-z0-9_-]{3,}|nw-\d+-\d+)\b/i;

export interface MeetupIcsInput {
  uid: string;
  dtstampMs: number;
  startMs: number;
  endMs?: number;
  summary: string;
  location: string;
  description?: string;
  sequence?: number;
  leakOptions?: LeakGuardOptions & Pick<LeakCheckOptions, "contactAllow">;
}

export class MeetupIcsLeakError extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(`Calendar invite blocked by leak check (${reasons.join(", ")})`);
    this.name = "MeetupIcsLeakError";
    this.reasons = [...reasons];
  }
}

export interface CalendarTokenPayload {
  app: string;
  oppId: string;
  memberId: string;
  exp: number;
  rev?: number;
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n|\u0085|\u2028|\u2029/g, "\\n");
}

function sanitizeUid(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9@._-]/g, "");
  if (cleaned === value && cleaned.length >= 4) return cleaned;
  // Sanitizing is lossy: "a/b/c/d" and "abcd" would otherwise share a UID,
  // so a calendar would treat two different invites as one event. Keep a
  // deterministic fingerprint of the original uid when anything was
  // stripped (or the uid was too short to stand on its own).
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const base = (cleaned || "meetup").slice(0, 64);
  return `${base}-${(h >>> 0).toString(16).padStart(8, "0")}@thenetwork.invalid`;
}

function formatUtcIcs(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError("ICS timestamp must be finite");
  return new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");
}

export function foldIcsLine(line: string): string {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const ch of line) {
    const width = TEXT_ENCODER.encode(ch).length;
    if (bytes + width > 75) {
      parts.push(part);
      part = " ";
      bytes = 1;
    }
    part += ch;
    bytes += width;
  }
  return [...parts, part].join("\r\n");
}

export function checkMeetupIcsLeaks(input: Pick<MeetupIcsInput, "summary" | "description" | "leakOptions"> & { readonly location?: string }): string[] {
  const guard = new LeakGuard({
    contacts: true,
    canaryShapes: true,
    ...input.leakOptions,
  });
  const fields = [input.summary, ...(input.location ? [input.location] : []), ...(input.description ? [input.description] : [])];
  const contactAllow = input.leakOptions?.contactAllow;
  const checkOptions = contactAllow ? { contactAllow } : {};
  const reasons = new Set<string>();
  for (const field of fields) {
    for (const reason of guard.check(field, checkOptions)) reasons.add(reason);
    if (INTERNAL_ID_RE.test(field)) reasons.add("internal:id");
  }
  if (fields.length > 1) {
    for (const reason of guard.check(fields.join(" "), checkOptions)) reasons.add(reason);
  }
  return [...reasons];
}

export function buildMeetupIcs(input: MeetupIcsInput): string {
  const leaks = checkMeetupIcsLeaks(input);
  if (leaks.length) throw new MeetupIcsLeakError(leaks);
  const startMs = Math.floor(input.startMs);
  const endMs = input.endMs !== undefined && Number.isFinite(input.endMs) && Math.floor(input.endMs / 1000) > Math.floor(startMs / 1000)
    ? Math.floor(input.endMs)
    : startMs + CALENDAR_DEFAULT_DURATION_MS;
  const dtstampMs = Math.floor(input.dtstampMs);
  const sequence = input.sequence !== undefined && Number.isSafeInteger(input.sequence) && input.sequence >= 0
    ? input.sequence
    : 0;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//The Network//Meetup//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${sanitizeUid(input.uid)}`,
    `DTSTAMP:${formatUtcIcs(dtstampMs)}`,
    `DTSTART:${formatUtcIcs(startMs)}`,
    `DTEND:${formatUtcIcs(endMs)}`,
    `SEQUENCE:${sequence}`,
    `SUMMARY:${escapeIcsText(input.summary.trim() || "The Network meetup")}`,
    ...(input.location.trim() ? [`LOCATION:${escapeIcsText(input.location.trim())}`] : []),
    ...(input.description?.trim() ? [`DESCRIPTION:${escapeIcsText(input.description.trim())}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ];
  return lines.map(foldIcsLine).join("\r\n");
}

export function isOwnCalendarIcsUrl(url: string, domain: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password || parsed.port !== "") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const expected = domain.trim().replace(/^\.+|\.+$/g, "").toLowerCase();
  if (!expected) return false;
  if (host !== expected && !host.endsWith(`.${expected}`)) return false;
  if (parsed.search || parsed.hash) return false;
  return /^\/cal\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.ics$/.test(parsed.pathname);
}
