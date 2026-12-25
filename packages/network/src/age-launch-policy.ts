// v1 launch age policy gate.
//
// Defaults to 18+ adults only (`NETWORK_ALLOW_MINORS` unset or falsy) while preserving
// all 13-17 teen friendship safety rules intact when `NETWORK_ALLOW_MINORS=1` is enabled
// (for example on the dedicated teen-verified branch or once real age assurance is live).
import { ADULT_AGE, MIN_MEMBER_AGE, canBeMatched, canJoin, isAppId, validAge, type AppId } from "@thenetwork/core";

/** Default minor-participation policy on this branch (false = 18+ adults only at v1 launch). */
export const DEFAULT_ALLOW_MINORS = false;

/** Verified claimed-adult age band (18-21) where step-up ID assurance blocks lying minors. */
export const YOUNG_ADULT_STEP_UP_MAX_AGE = 21;

export type AgeLaunchPolicyEnv = Readonly<Record<string, string | undefined>>;

export interface AgeLaunchPolicySummary {
  readonly allowMinors: boolean;
  readonly minJoinAge: number;
  readonly minAdultMatchingAge: number;
  readonly minDatingAge: number;
  readonly minWorkAge: number;
  readonly teenFriendshipIntrosAllowed: boolean;
  readonly requiresVerifiedAgeForTeenRosters: boolean;
  readonly youngAdultStepUpMaxAge: number;
}

/**
 * Returns whether 13-17 minors may join and enter verified friendship introductions.
 * Defaults to `DEFAULT_ALLOW_MINORS` (false = 18+ only at v1 launch) unless explicitly
 * overridden via `NETWORK_ALLOW_MINORS=1|true` or `NETWORK_ALLOW_MINORS=0|false`.
 */
export function allowMinorsFromEnv(env: AgeLaunchPolicyEnv = process.env): boolean {
  if (!env || typeof env !== "object" || !Object.hasOwn(env, "NETWORK_ALLOW_MINORS")) {
    return DEFAULT_ALLOW_MINORS;
  }
  const rawVal = env.NETWORK_ALLOW_MINORS;
  const raw = typeof rawVal === "string" ? rawVal.trim().toLowerCase() : undefined;
  if (raw === undefined || raw === "") return DEFAULT_ALLOW_MINORS;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return DEFAULT_ALLOW_MINORS;
}

/** Minimum age allowed to join under the active launch policy (18 at v1 launch, 13 when minors enabled). */
export function minJoinAgeForPolicy(allowMinors: boolean): number {
  return allowMinors ? MIN_MEMBER_AGE : ADULT_AGE;
}

/** Whether a member of `age` may join The Network under the active launch policy. */
export function canJoinUnderLaunchPolicy(age: unknown, env: AgeLaunchPolicyEnv = process.env): boolean {
  if (!validAge(age)) return false;
  if (canBeMatched(age)) return true;
  return allowMinorsFromEnv(env) && canJoin(age);
}

/**
 * Whether a member of `age` may enter a given lane/app under the active launch policy.
 * - Under 13: never allowed in any lane.
 * - 13-17: NEVER allowed in dating (`love`) or work (`career`); allowed in `friendship`/`ntwrk`
 *   only when `allowMinorsFromEnv(env)` is true.
 * - 18+: allowed in all lanes.
 */
export function canEnterLaneUnderLaunchPolicy(
  age: unknown,
  app: AppId,
  env: AgeLaunchPolicyEnv = process.env,
): boolean {
  if (!validAge(age) || !isAppId(app)) return false;
  if (canBeMatched(age)) return true;
  if (!allowMinorsFromEnv(env) || !canJoin(age)) return false;
  return app === "friendship" || app === "ntwrk";
}

/** Whether teen friendship introductions (13-17 with <=2 yr gap) may be turned on in matching. */
export function canMatchTeenIntrosUnderLaunchPolicy(env: AgeLaunchPolicyEnv = process.env): boolean {
  return allowMinorsFromEnv(env);
}

/**
 * Whether a member's claimed age requires verified age assurance before matching:
 * - Any minor (13-17) or teen-roster partner (18) always requires verified age pass.
 * - Claimed young adults (18-21) require step-up ID verification when `requireYoungAdultStepUp`
 *   is enabled (blocks minors lying as 18-21 in adult friendship/dating pools).
 * - Dating (`love`) always requires verified liveness + age when `requireDatingVerification` is true.
 */
export function requiresAgeVerification(opts: {
  age: unknown;
  app: AppId;
  inTeenRoster?: boolean;
  requireYoungAdultStepUp?: boolean;
  requireDatingVerification?: boolean;
}): boolean {
  if (!opts || typeof opts !== "object") return true;
  if (!validAge(opts.age) || !isAppId(opts.app)) return true;
  if (!canBeMatched(opts.age) || opts.inTeenRoster) return true;
  if (opts.app === "love" && opts.requireDatingVerification !== false) return true;
  if (opts.requireYoungAdultStepUp && opts.age <= YOUNG_ADULT_STEP_UP_MAX_AGE) return true;
  return false;
}

/** Structured summary of the effective launch age policy for health/admin/UI inspection. */
export function agePolicySummary(env: AgeLaunchPolicyEnv = process.env): AgeLaunchPolicySummary {
  const allowMinors = allowMinorsFromEnv(env);
  return {
    allowMinors,
    minJoinAge: minJoinAgeForPolicy(allowMinors),
    minAdultMatchingAge: ADULT_AGE,
    minDatingAge: ADULT_AGE,
    minWorkAge: ADULT_AGE,
    teenFriendshipIntrosAllowed: allowMinors,
    requiresVerifiedAgeForTeenRosters: true,
    youngAdultStepUpMaxAge: YOUNG_ADULT_STEP_UP_MAX_AGE,
  };
}
