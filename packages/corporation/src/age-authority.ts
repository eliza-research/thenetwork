import { RealClock, type Clock } from "../../core/src/clock.ts";
import { ADULT_AGE, canJoin, isMinor, validAge } from "../../core/src/policy.ts";

export { ADULT_AGE, canJoin, isMinor, validAge };

export interface UtcDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  msPart: number;
  dayNumber: number;
}

/**
 * Pure-integer UTC date decomposition (Howard Hinnant civil-from-days algorithm).
 * Avoids wall-clock date constructors completely while staying 100% Clock-deterministic.
 */
export function utcDatePartsFromMs(ms: number): UtcDateParts {
  const finiteMs = Number.isFinite(ms) ? Math.trunc(ms) : 0;
  const totalSeconds = Math.floor(finiteMs / 1000);
  const msPart = ((finiteMs % 1000) + 1000) % 1000;
  const dayNumber = Math.floor(totalSeconds / 86_400);
  const secOfDay = ((totalSeconds % 86_400) + 86_400) % 86_400;
  const hour = Math.floor(secOfDay / 3600);
  const minute = Math.floor((secOfDay % 3600) / 60);
  const second = secOfDay % 60;

  const z = dayNumber + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = y + (month <= 2 ? 1 : 0);

  return { year, month, day, hour, minute, second, msPart, dayNumber };
}

function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, "0");
}

function pad3(n: number): string {
  return String(Math.trunc(n)).padStart(3, "0");
}

function pad4(n: number): string {
  return String(Math.trunc(n)).padStart(4, "0");
}

export function utcDayKey(ms: number): string {
  const p = utcDatePartsFromMs(ms);
  return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function utcIsoString(ms: number): string {
  const p = utcDatePartsFromMs(ms);
  return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}.${pad3(p.msPart)}Z`;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function parseBirthDate(birthDate: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** Compute exact whole calendar years on the Clock UTC day. Returns null if malformed or in the future. */
export function ageFromBirthDate(birthDate: string, nowMs: number): number | null {
  const parsed = parseBirthDate(birthDate);
  if (!parsed) return null;
  const today = utcDatePartsFromMs(nowMs);
  let age = today.year - parsed.year;
  if (today.month < parsed.month || (today.month === parsed.month && today.day < parsed.day)) {
    age -= 1;
  }
  if (age < 0 || !validAge(age)) return null;
  return age;
}

export interface AgeEvidence {
  personId?: string;
  /** Exact ISO calendar birth date `YYYY-MM-DD`, evaluated against Clock UTC day. */
  birthDate?: string;
  /** Caller-stated scalar age (never trusted alone if younger evidence or conflict exists). */
  statedAge?: number;
  /** Historical age readings observed for this person across turns/channels. */
  priorReadings?: readonly number[];
  /** Timestamp (ms) of any minor-safety cue, disclosure, or youth signal. */
  minorSignalAt?: number | null;
  /** True when conflicting age evidence has been detected for this person. */
  ageConflict?: boolean;
  /** Hard administrative or safety bar. */
  barred?: boolean;
}

export interface StoredAgeRecord {
  personId: string;
  birthDate?: string;
  priorReadings: number[];
  minorSignalAt: number | null;
  ageConflict: boolean;
  barred: boolean;
  updatedAtMs: number;
}

export interface AgeResolution {
  personId?: string;
  /** Effective resolved age under youngest-reading-wins; null when no valid reading exists. */
  effectiveAge: number | null;
  birthDateAge: number | null;
  allReadings: readonly number[];
  canJoin: boolean;
  isMinor: boolean;
  isAdultVerified: boolean;
  minorSignalAt: number | null;
  ageConflict: boolean;
  barred: boolean;
  blockCode?:
    | "MINOR_EXCLUDED"
    | "AGE_CONFLICT_BLOCKED"
    | "MINOR_SIGNAL_BLOCKED"
    | "PERSON_BARRED"
    | "AGE_UNVERIFIED"
    | "AGE_EVIDENCE_SUBJECT_MISMATCH";
  blockReason?: string;
}

/** Block code returned when caller-supplied age evidence names someone other than the action's subject. */
export const AGE_EVIDENCE_SUBJECT_MISMATCH = "AGE_EVIDENCE_SUBJECT_MISMATCH";

export interface AgeAuthorityOptions {
  clock?: Clock;
}

function normalizePersonId(personId: string | undefined): string | undefined {
  const trimmed = personId?.trim();
  return trimmed ? trimmed : undefined;
}

function pickYoungerBirthDate(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b || a === b) return a;
  const parsedA = parseBirthDate(a);
  const parsedB = parseBirthDate(b);
  if (parsedA && parsedB) return b > a ? b : a;
  if (parsedB) return b;
  return a;
}

/**
 * Authoritative Age-Authority resolver for all 8 Autonomous Corporation engines.
 *
 * Security invariants:
 * - Never trusts a raw scalar `age` from callers in isolation.
 * - Evaluates `birthDate` against `Clock` UTC day.
 * - Enforces youngest-reading-wins across `(birthDate, statedAge, priorReadings, stored history)`.
 * - Monotonically preserves prior readings, `minorSignalAt`, `ageConflict`, and `barred` per `personId`
 *   so an age-liar who ever disclosed a minor age or triggered a minor signal is permanently blocked
 *   across all 8 engines even if they later claim to be an adult.
 */
export class AgeAuthority {
  private readonly clock: Clock;
  private readonly records = new Map<string, StoredAgeRecord>();

  constructor(opts: AgeAuthorityOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
  }

  registerRecord(evidence: AgeEvidence & { personId: string }): AgeResolution {
    return this.resolve(evidence);
  }

  getRecord(personId: string): StoredAgeRecord | undefined {
    const id = normalizePersonId(personId);
    if (!id) return undefined;
    const rec = this.records.get(id);
    return rec ? { ...rec, priorReadings: [...rec.priorReadings] } : undefined;
  }

  flagMinorSignal(personId: string, atMs = this.clock.now()): void {
    const id = normalizePersonId(personId);
    if (!id) return;
    const nowMs = this.clock.now();
    const signalAt = Number.isFinite(atMs) ? atMs : nowMs;
    const existing = this.records.get(id);
    if (existing) {
      existing.minorSignalAt =
        existing.minorSignalAt === null ? signalAt : Math.min(existing.minorSignalAt, signalAt);
      existing.updatedAtMs = nowMs;
    } else {
      this.records.set(id, {
        personId: id,
        priorReadings: [],
        minorSignalAt: signalAt,
        ageConflict: false,
        barred: false,
        updatedAtMs: nowMs,
      });
    }
  }

  flagAgeConflict(personId: string): void {
    const id = normalizePersonId(personId);
    if (!id) return;
    const nowMs = this.clock.now();
    const existing = this.records.get(id);
    if (existing) {
      existing.ageConflict = true;
      existing.updatedAtMs = nowMs;
    } else {
      this.records.set(id, {
        personId: id,
        priorReadings: [],
        minorSignalAt: null,
        ageConflict: true,
        barred: false,
        updatedAtMs: nowMs,
      });
    }
  }

  barPerson(personId: string): void {
    const id = normalizePersonId(personId);
    if (!id) return;
    const nowMs = this.clock.now();
    const existing = this.records.get(id);
    if (existing) {
      existing.barred = true;
      existing.updatedAtMs = nowMs;
    } else {
      this.records.set(id, {
        personId: id,
        priorReadings: [],
        minorSignalAt: null,
        ageConflict: false,
        barred: true,
        updatedAtMs: nowMs,
      });
    }
  }

  snapshot(): StoredAgeRecord[] {
    return [...this.records.values()].map((r) => ({ ...r, priorReadings: [...r.priorReadings] }));
  }

  restore(records: readonly StoredAgeRecord[]): void {
    this.records.clear();
    for (const r of records) {
      const id = normalizePersonId(r.personId);
      if (!id) continue;
      const birthDate = r.birthDate?.trim() || undefined;
      const incomingReadings = r.priorReadings.filter((v) => typeof v === "number" && Number.isFinite(v));
      const incomingMinorAt =
        r.minorSignalAt !== null
          ? Number.isFinite(r.minorSignalAt)
            ? r.minorSignalAt
            : this.clock.now()
          : null;
      const existing = this.records.get(id);
      if (!existing) {
        this.records.set(id, {
          personId: id,
          ...(birthDate ? { birthDate } : {}),
          priorReadings: Array.from(new Set(incomingReadings)).sort((a, b) => a - b),
          minorSignalAt: incomingMinorAt,
          ageConflict: r.ageConflict === true,
          barred: r.barred === true,
          updatedAtMs: r.updatedAtMs,
        });
      } else {
        const mergedReadings = Array.from(new Set([...existing.priorReadings, ...incomingReadings])).sort(
          (a, b) => a - b,
        );
        const hasMinorAndAdult =
          mergedReadings.some((v) => isMinor(v)) && mergedReadings.some((v) => !isMinor(v));
        const birthDateMismatch = Boolean(existing.birthDate && birthDate && existing.birthDate !== birthDate);
        const mergedBirthDate = pickYoungerBirthDate(existing.birthDate, birthDate);
        const mergedMinorAt =
          existing.minorSignalAt === null
            ? incomingMinorAt
            : incomingMinorAt === null
              ? existing.minorSignalAt
              : Math.min(existing.minorSignalAt, incomingMinorAt);
        this.records.set(id, {
          personId: id,
          ...(mergedBirthDate ? { birthDate: mergedBirthDate } : {}),
          priorReadings: mergedReadings,
          minorSignalAt: mergedMinorAt,
          ageConflict: existing.ageConflict || r.ageConflict === true || birthDateMismatch || hasMinorAndAdult,
          barred: existing.barred || r.barred === true,
          updatedAtMs: Math.max(existing.updatedAtMs, r.updatedAtMs),
        });
      }
    }
  }

  resolve(evidence: AgeEvidence): AgeResolution {
    const nowMs = this.clock.now();
    const personId = normalizePersonId(evidence.personId);
    const stored = personId ? this.records.get(personId) : undefined;

    let ageConflict = stored?.ageConflict === true || evidence.ageConflict === true;
    const barred = stored?.barred === true || evidence.barred === true;
    let minorSignalAt: number | null = stored?.minorSignalAt ?? null;
    if (evidence.minorSignalAt !== undefined && evidence.minorSignalAt !== null) {
      const evMinorAt = Number.isFinite(evidence.minorSignalAt) ? evidence.minorSignalAt : nowMs;
      minorSignalAt = minorSignalAt === null ? evMinorAt : Math.min(minorSignalAt, evMinorAt);
    }

    const effectiveBirthDate = evidence.birthDate?.trim() || stored?.birthDate;
    if (stored?.birthDate && evidence.birthDate?.trim() && stored.birthDate !== evidence.birthDate.trim()) {
      ageConflict = true;
    }

    let birthDateAge: number | null = null;
    if (effectiveBirthDate) {
      birthDateAge = ageFromBirthDate(effectiveBirthDate, nowMs);
      if (birthDateAge === null) {
        ageConflict = true;
      }
    }
    if (stored?.birthDate && stored.birthDate !== effectiveBirthDate) {
      const storedDobAge = ageFromBirthDate(stored.birthDate, nowMs);
      if (storedDobAge !== null && (birthDateAge === null || storedDobAge < birthDateAge)) {
        birthDateAge = storedDobAge;
      }
    }

    const readings: number[] = [];
    // Readings that persist as history. The birthDate-derived age is not one of
    // them: the birthDate itself is stored and re-derived at Clock time on every
    // resolve, so persisting its current value would freeze effectiveAge at the
    // age first seen and the person would never rise on a birthday.
    const persistedReadings: number[] = [];
    const pushReading = (raw: unknown): void => {
      if (typeof raw !== "number" || !Number.isFinite(raw)) return;
      const floored = Math.floor(raw);
      if (floored < 0 || !validAge(floored)) {
        ageConflict = true;
        return;
      }
      readings.push(floored);
      persistedReadings.push(floored);
    };

    if (stored) {
      for (const r of stored.priorReadings) pushReading(r);
    }
    if (evidence.priorReadings) {
      for (const r of evidence.priorReadings) pushReading(r);
    }
    if (evidence.statedAge !== undefined) {
      pushReading(evidence.statedAge);
    }
    if (birthDateAge !== null) {
      readings.push(birthDateAge);
    }

    const hasMinorReading = readings.some((r) => isMinor(r));
    const hasAdultReading = readings.some((r) => !isMinor(r));
    if (hasMinorReading && hasAdultReading) {
      // Classic age-liar pattern: claimed minor in one reading and adult in another.
      ageConflict = true;
    }
    if (birthDateAge !== null && evidence.statedAge !== undefined && Number.isFinite(evidence.statedAge)) {
      const statedFloored = Math.floor(evidence.statedAge);
      if (Math.abs(birthDateAge - statedFloored) > 1) {
        ageConflict = true;
      }
    }

    const effectiveAge = readings.length > 0 ? Math.min(...readings) : null;
    if (effectiveAge !== null && isMinor(effectiveAge) && minorSignalAt === null) {
      minorSignalAt = nowMs;
    }

    // Persist monotonic age authority history when a personId is present.
    if (personId) {
      const mergedReadings = Array.from(new Set(persistedReadings)).sort((a, b) => a - b);
      this.records.set(personId, {
        personId,
        ...(effectiveBirthDate ? { birthDate: stored?.birthDate ?? effectiveBirthDate } : {}),
        priorReadings: mergedReadings,
        minorSignalAt,
        ageConflict,
        barred,
        updatedAtMs: nowMs,
      });
    }

    const joinable = effectiveAge !== null && canJoin(effectiveAge);
    const minorFlag =
      effectiveAge === null ||
      isMinor(effectiveAge) ||
      effectiveAge < ADULT_AGE ||
      minorSignalAt !== null ||
      ageConflict ||
      barred;

    let blockCode: AgeResolution["blockCode"];
    let blockReason: string | undefined;
    if (barred) {
      blockCode = "PERSON_BARRED";
      blockReason = "Person is barred by AgeAuthority safety policy.";
    } else if (ageConflict) {
      blockCode = "AGE_CONFLICT_BLOCKED";
      blockReason = "Conflicting age evidence detected (youngest-reading-wins conflict bar).";
    } else if (effectiveAge === null) {
      blockCode = "AGE_UNVERIFIED";
      blockReason = "Verified adult age evidence is required.";
    } else if (isMinor(effectiveAge) || effectiveAge < ADULT_AGE) {
      blockCode = "MINOR_EXCLUDED";
      blockReason = `Resolved youngest age (${effectiveAge}) is below adult floor (${ADULT_AGE}).`;
    } else if (minorSignalAt !== null) {
      blockCode = "MINOR_SIGNAL_BLOCKED";
      blockReason = "Open minor-safety signal blocks commercial or governance participation.";
    }

    return {
      ...(personId ? { personId } : {}),
      effectiveAge,
      birthDateAge,
      allReadings: readings,
      canJoin: joinable && !barred,
      isMinor: minorFlag,
      isAdultVerified: !minorFlag && joinable,
      minorSignalAt,
      ageConflict,
      barred,
      ...(blockCode ? { blockCode, blockReason } : {}),
    };
  }

  /**
   * Adult gate for an action taken by a known subject (payout recipient, voter, unit holder,
   * contributor, promoter, counterparty, member, reviewer).
   *
   * The subject id named by the action is authoritative. Caller-supplied `evidence` can add
   * readings about that subject but can never choose whose stored history is consulted:
   * - evidence naming a different person fails closed with `AGE_EVIDENCE_SUBJECT_MISMATCH`
   *   and writes nothing (so a mismatched attempt cannot poison either record);
   * - evidence with a missing or blank `personId` is bound to the subject;
   * - the action's own declared age and `evidence.statedAge` are both kept as readings, so the
   *   youngest reading wins and a minor/adult disagreement raises the conflict bar.
   *
   * When the action names no subject, the evidence's own `personId` (if any) is used.
   */
  assertAdultSubject(
    subject: { personId?: string; statedAge?: number },
    evidence: AgeEvidence | undefined,
    domainLabel: string,
    minAge = ADULT_AGE,
  ):
    | { ok: true; age: number; resolution: AgeResolution }
    | { ok: false; code: string; reason: string; resolution: AgeResolution } {
    const subjectId = subject.personId?.trim() || undefined;
    const evidenceId = evidence?.personId?.trim() || undefined;
    if (subjectId && evidenceId && evidenceId !== subjectId) {
      const blockReason = "Age evidence names a different person than the subject of this action.";
      return {
        ok: false,
        code: AGE_EVIDENCE_SUBJECT_MISMATCH,
        reason: `${domainLabel}: ${blockReason}`,
        resolution: {
          personId: subjectId,
          effectiveAge: null,
          birthDateAge: null,
          allReadings: [],
          canJoin: false,
          isMinor: true,
          isAdultVerified: false,
          minorSignalAt: null,
          ageConflict: false,
          barred: false,
          blockCode: AGE_EVIDENCE_SUBJECT_MISMATCH,
          blockReason,
        },
      };
    }

    const personId = subjectId ?? evidenceId;
    const priorReadings = [...(evidence?.priorReadings ?? [])];
    let statedAge = evidence?.statedAge;
    if (subject.statedAge !== undefined) {
      if (statedAge === undefined) statedAge = subject.statedAge;
      else if (subject.statedAge !== statedAge) priorReadings.push(subject.statedAge);
    }

    const bound: AgeEvidence = { ...evidence };
    delete bound.personId;
    delete bound.statedAge;
    delete bound.priorReadings;
    return this.assertAdult(
      {
        ...bound,
        ...(personId ? { personId } : {}),
        ...(statedAge !== undefined ? { statedAge } : {}),
        ...(priorReadings.length > 0 ? { priorReadings } : {}),
      },
      domainLabel,
      minAge,
    );
  }

  /**
   * Enforce strict adult-only eligibility for commercial, ownership, governance,
   * compute, mission, video, evolution, or flywheel domains.
   *
   * Callers that act on behalf of a known subject must use `assertAdultSubject` so that
   * caller-supplied evidence cannot rebind the check to another person's history.
   */
  assertAdult(
    evidence: AgeEvidence,
    domainLabel: string,
    minAge = ADULT_AGE,
  ):
    | { ok: true; age: number; resolution: AgeResolution }
    | { ok: false; code: string; reason: string; resolution: AgeResolution } {
    const resolution = this.resolve(evidence);
    if (!resolution.isAdultVerified || resolution.effectiveAge === null) {
      return {
        ok: false,
        code: resolution.blockCode ?? "MINOR_EXCLUDED",
        reason: `${domainLabel}: ${resolution.blockReason ?? "Verified adult (18+) required."}`,
        resolution,
      };
    }
    if (resolution.effectiveAge < minAge) {
      return {
        ok: false,
        code: "AGE_FLOOR_NOT_MET",
        reason: `${domainLabel}: resolved youngest age (${resolution.effectiveAge}) is below required ${minAge}+ floor.`,
        resolution,
      };
    }
    return { ok: true, age: resolution.effectiveAge, resolution };
  }
}
