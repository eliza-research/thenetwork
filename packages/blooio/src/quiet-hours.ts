// Quiet hours in the recipient's local time zone (PRD 32.2, 32.9, 36.1).
// Default window 21:00-09:00 local: the PRD's "not after 9pm" example, inside Blooio's suggested 8am-8pm-ish
// sending window for new conversations. Replies to a member's own message and compliance replies are exempt.
import { CITY_TZ as CORE_CITY_TZ, MINUTE, cityTimezone, getCity, withinQuietHours } from "@thenetwork/core";
import { applyQuietHoursSpread } from "../../core/src/pacing/jitter.ts";

interface ZonedDateTime {
  readonly epochMilliseconds: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly millisecond: number;
  getTimeZoneTransition(direction: "next"): ZonedDateTime | null;
}

declare const Temporal: {
  Instant: {
    fromEpochMilliseconds(ms: number): { toZonedDateTimeISO(timeZone: string): ZonedDateTime };
  };
};

export interface QuietSpreadOptions {
  key: string;
  windowMs?: number;
}

export interface QuietWindow {
  /** Local hour (0-23) quiet hours start. */
  startHour: number;
  /** Local hour (0-23) quiet hours end (exclusive). */
  endHour: number;
}

export const DEFAULT_QUIET: QuietWindow = { startHour: 21, endHour: 9 };

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Local minutes since midnight in `tz`. Throws RangeError for an invalid IANA zone. */
export function localMinutes(ms: number, tz: string): number {
  const parts = fmt(tz).formatToParts(new Date(ms));
  const h = Number(parts.find((p) => p.type === "hour")?.value);
  const m = Number(parts.find((p) => p.type === "minute")?.value);
  return h * 60 + m;
}

export function isQuietAt(ms: number, tz: string, w: QuietWindow = DEFAULT_QUIET): boolean {
  if (w.startHour === w.endHour) return false;
  return withinQuietHours(localMinutes(ms, tz), w.startHour * 60, w.endHour * 60);
}

/** The first instant at or after `ms` that is outside quiet hours. */
export function nextAllowedAt(ms: number, tz: string, w: QuietWindow = DEFAULT_QUIET, spread?: QuietSpreadOptions): number {
  if (!isQuietAt(ms, tz, w)) return ms;
  const end = w.endHour * 60;
  let cursor = Temporal.Instant.fromEpochMilliseconds(Math.floor(ms)).toZonedDateTimeISO(tz);
  let openAt: number;
  for (;;) {
    const minutes = cursor.hour * 60 + cursor.minute;
    const untilEnd = minutes < end ? end - minutes : 24 * 60 - minutes + end;
    const minuteStart = cursor.epochMilliseconds - cursor.second * 1000 - cursor.millisecond;
    openAt = minuteStart + untilEnd * MINUTE;
    const transition = cursor.getTimeZoneTransition("next");
    if (!transition || openAt < transition.epochMilliseconds) break;
    if (!isQuietAt(transition.epochMilliseconds, tz, w)) {
      openAt = transition.epochMilliseconds;
      break;
    }
    cursor = transition;
  }
  if (spread && spread.windowMs && spread.windowMs > 0) {
    return applyQuietHoursSpread(openAt, spread.key, spread.windowMs);
  }
  return openAt;
}

export const CITY_TZ: Record<string, string> = {
  ...CORE_CITY_TZ,
  chicago: "America/Chicago",
  miami: "America/New_York",
};

/** True if `tz` is an IANA zone this runtime understands. Never throws. */
export function isValidTimeZone(tz: string | undefined | null): tz is string {
  if (!tz || typeof tz !== "string") return false;
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}

/**
 * The zone to use for quiet hours: the member's own zone if valid, else the zone of their city, else null
 * (the caller must not send agent-initiated messages to someone whose local time it cannot compute).
 */
export function resolveTimeZone(tz: string | undefined, city?: string): string | null {
  const trimmed = tz?.trim();
  if (isValidTimeZone(trimmed)) return trimmed;
  if (!city) return null;
  // The member's city may arrive as its display name ("New York", "San Francisco",
  // "Los Angeles") rather than its registry id (nyc, sf, la); both name the same zone.
  const spelled = city.trim().toLowerCase().replace(/\s+/g, " ");
  const normalized = ({ "new york": "nyc", "new york city": "nyc", "san francisco": "sf", "los angeles": "la" } as Record<string, string>)[spelled] ?? spelled;
  const byCity = cityTimezone(normalized) ?? getCity(normalized)?.tz ?? CITY_TZ[normalized];
  return isValidTimeZone(byCity) ? byCity : null;
}
