// Verified age-assurance gate for 13-17 teen friendship rosters and claimed 18-21 young adults.
//
// Closes both simulation safety gaps identified before enabling teen matching:
// 1. Every participant in a teen friendship roster (aged 13-18, <=2 yr birth gap) must hold
//    verified `verify:age:pass` AND `verify:liveness:pass` with zero `verify:age:fail` and
//    zero uncleared `safety:age_signal` cues (never blanket-passed; never dating or work).
// 2. Every claimed young adult (18-21) must pass step-up ID verification (`verify:age:pass`)
//    before entering adult matching so minors lying as 18-21 cannot enter adult pools.
// 3. Staff / automated review may NEVER clear `safety:age_signal` without an active `verify:age:pass`.
import {
  ADULT_AGE,
  canBeMatched,
  earliestDayKeyOf,
  latestDayKeyOf,
  type AppId,
  type MemberId,
} from "@thenetwork/core";
import { sidesAllowed } from "@thenetwork/core/rules/friendIntroAge";
import { ageOnDay } from "@thenetwork/core/rules/memberAge";
import {
  allowMinorsFromEnv,
  requiresAgeVerification,
  type AgeLaunchPolicyEnv,
} from "./age-launch-policy.ts";

export interface VerifiedMemberAgeState {
  readonly memberId: MemberId;
  readonly birthKey: number;
  readonly birthExact: boolean;
  readonly ageConflict?: boolean;
  readonly teenBarred?: boolean;
  readonly ageVerified: boolean;
  readonly livenessVerified: boolean;
  readonly ageCheckFailed?: boolean;
  readonly hasAgeSignal?: boolean;
  readonly reviewCleared?: boolean;
}

export type VerifiedRosterGateResult =
  | { readonly ok: true; readonly rosterKind: "adult" | "teen_friendship" }
  | { readonly ok: false; readonly reason: string; readonly blockedMemberId?: MemberId };

/**
 * Whether an active `safety:age_signal` cue is still unresolved.
 * Per `spec/safetyCase.md`, a generic review clearance CANNOT clear an age signal
 * unless the member also holds a verified DOB pass (`ageVerified === true`).
 */
export function hasUnresolvedAgeSignal(member: Pick<
  VerifiedMemberAgeState,
  "hasAgeSignal" | "reviewCleared" | "ageVerified" | "ageCheckFailed"
>): boolean {
  if (member.ageCheckFailed) return true;
  if (!member.hasAgeSignal) return false;
  return !(member.reviewCleared === true && member.ageVerified === true);
}

/**
 * Enforce verified Stripe Identity / age-assurance admission across a candidate roster.
 */
export function evaluateVerifiedRosterGate(opts: {
  readonly app: AppId;
  readonly category: "social" | "hobby" | "romance" | "work";
  readonly roster: readonly VerifiedMemberAgeState[];
  readonly nowMs: number;
  readonly env?: AgeLaunchPolicyEnv;
  readonly teenIntrosEnabled?: boolean;
}): VerifiedRosterGateResult {
  const { app, category, roster, nowMs } = opts;
  if (roster.length < 2) {
    return { ok: false, reason: "roster_too_small" };
  }
  const allowMinors = allowMinorsFromEnv(opts.env);
  const teenIntrosOn = (opts.teenIntrosEnabled ?? allowMinors) && allowMinors;
  const minDay = earliestDayKeyOf(nowMs);
  const maxDay = latestDayKeyOf(nowMs);

  const enriched = roster.map(m => ({
    member: m,
    age: ageOnDay(m.birthKey, minDay),
  }));

  const hasMinor = enriched.some(x => !canBeMatched(x.age));

  // Hard rule: minors can NEVER enter dating (`love` / `romance`) or work (`career` / `work`).
  if (hasMinor) {
    if (!teenIntrosOn) return { ok: false, reason: "teen_intros_disabled" };
    if (app !== "friendship" && app !== "ntwrk") return { ok: false, reason: "minor_disallowed_app" };
    if (category !== "social" && category !== "hobby") return { ok: false, reason: "minor_disallowed_lane" };
  }

  for (const { member, age } of enriched) {
    if (member.ageCheckFailed) {
      return { ok: false, reason: "age_check_failed", blockedMemberId: member.memberId };
    }
    if (member.ageConflict) {
      return { ok: false, reason: "age_conflict", blockedMemberId: member.memberId };
    }
    if (hasUnresolvedAgeSignal(member)) {
      return { ok: false, reason: "unresolved_age_signal", blockedMemberId: member.memberId };
    }
    if (hasMinor) {
      if (member.teenBarred) {
        return { ok: false, reason: "teen_barred", blockedMemberId: member.memberId };
      }
      if (!member.birthExact || !member.ageVerified || !member.livenessVerified) {
        return { ok: false, reason: "teen_roster_unverified", blockedMemberId: member.memberId };
      }
    } else {
      const needsVerify = requiresAgeVerification({
        age,
        app,
        inTeenRoster: false,
        requireYoungAdultStepUp: true,
        requireDatingVerification: true,
      });
      if (needsVerify && (!member.ageVerified || (app === "love" && !member.livenessVerified))) {
        return {
          ok: false,
          reason: age <= 21 ? "young_adult_step_up_unverified" : "dating_verification_required",
          blockedMemberId: member.memberId,
        };
      }
    }
  }

  if (hasMinor) {
    for (let i = 0; i < enriched.length; i++) {
      for (let j = i + 1; j < enriched.length; j++) {
        const a = enriched[i]!;
        const b = enriched[j]!;
        const sideA = { adult: a.age >= ADULT_AGE, ready: true, birthKey: a.member.birthKey };
        const sideB = { adult: b.age >= ADULT_AGE, ready: true, birthKey: b.member.birthKey };
        if (!sidesAllowed(true, true, minDay, maxDay, sideA, sideB)) {
          return { ok: false, reason: "teen_age_gap_violation", blockedMemberId: b.member.memberId };
        }
      }
    }
    return { ok: true, rosterKind: "teen_friendship" };
  }

  return { ok: true, rosterKind: "adult" };
}
