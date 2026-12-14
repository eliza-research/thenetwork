import {
  candidateRankScorePaymentBlind,
  type BillingKind,
} from "../../../core/src/generated/corpHiringCompliance.ts";

/**
 * Employer role record containing commercial billing fields.
 * MUST NEVER be passed directly into candidate matching/ranking functions.
 */
export interface EmployerRoleWithBilling {
  readonly roleId: string;
  readonly employerId: string;
  readonly companyName: string;
  readonly title: string;
  readonly city: string;
  readonly workMode: "onsite" | "hybrid" | "remote";
  readonly compMinCents: number;
  readonly compMaxCents: number;
  readonly requiredSkills: readonly string[];
  readonly niceSkills: readonly string[];
  readonly seniority: "junior" | "mid" | "senior" | "staff" | "principal";
  readonly department: string;
  readonly sourceAts: "greenhouse" | "lever" | "ashby" | "direct_intake";
  readonly canonicalUrl: string;
  readonly verifiedEmployer: boolean;
  // Commercial / billing fields stripped before ranking:
  readonly billingKind: BillingKind;
  readonly monthlySaasCents: number;
  readonly placementFeeCents: number;
  readonly placementFeeBps: number;
  readonly isPaidEmployer: boolean;
  readonly stripeSubscriptionId?: string;
}

/**
 * Payment-blind candidate-scoring role DTO.
 * Strictly allowlisted to job-fit attributes only — zero employer billing, fee, or tier fields.
 */
export interface PaymentBlindRoleDto {
  readonly roleId: string;
  readonly employerId: string;
  readonly companyName: string;
  readonly title: string;
  readonly city: string;
  readonly workMode: "onsite" | "hybrid" | "remote";
  readonly compMinCents: number;
  readonly compMaxCents: number;
  readonly requiredSkills: readonly string[];
  readonly niceSkills: readonly string[];
  readonly seniority: "junior" | "mid" | "senior" | "staff" | "principal";
  readonly department: string;
  readonly sourceAts: "greenhouse" | "lever" | "ashby" | "direct_intake";
  readonly canonicalUrl: string;
  readonly verifiedEmployer: boolean;
}

export interface CandidateScoringProfile {
  readonly candidateId: string;
  readonly city: string;
  readonly skills: readonly string[];
  readonly seniority: "junior" | "mid" | "senior" | "staff" | "principal";
  readonly minCompCents: number;
  readonly acceptsRemote: boolean;
}

export interface CandidateRoleScore {
  readonly candidateId: string;
  readonly roleId: string;
  readonly employerId: string;
  readonly scoreBps: number;
}

const FORBIDDEN_BILLING_KEYS = new Set([
  "billingKind",
  "billingTier",
  "monthlySaasCents",
  "saasTierCents",
  "subscriptionTier",
  "stripeSubscriptionId",
  "placementFeeCents",
  "placementFeeBps",
  "commissionBps",
  "isPaidEmployer",
  "paidStatus",
  "employerFeeCents",
  "bidCents",
  "sponsorBidCents",
]);

const FORBIDDEN_BILLING_KEYS_NORMALIZED = new Set(
  [...FORBIDDEN_BILLING_KEYS].map((k) => k.toLowerCase().replace(/[_-]/g, "")),
);

function findForbiddenBillingKeys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) {
    const found: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      found.push(...findForbiddenBillingKeys(value[i], `${prefix}[${i}]`));
    }
    return found;
  }
  if (value instanceof Map) {
    const found: string[] = [];
    for (const [k, v] of value.entries()) {
      const key = String(k);
      const path = prefix ? `${prefix}.${key}` : key;
      if (FORBIDDEN_BILLING_KEYS_NORMALIZED.has(key.toLowerCase().replace(/[_-]/g, ""))) {
        found.push(path);
      }
      found.push(...findForbiddenBillingKeys(v, path));
    }
    return found;
  }
  if (value instanceof Set) {
    const found: string[] = [];
    let i = 0;
    for (const v of value.values()) {
      found.push(...findForbiddenBillingKeys(v, `${prefix}[${i}]`));
      i += 1;
    }
    return found;
  }
  const found: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (FORBIDDEN_BILLING_KEYS_NORMALIZED.has(k.toLowerCase().replace(/[_-]/g, ""))) {
      found.push(path);
    }
    found.push(...findForbiddenBillingKeys(v, path));
  }
  return found;
}

/**
 * Runtime guard asserting an object handed to candidate scoring carries ZERO employer billing fields.
 */
export function assertPaymentBlindDto(dto: unknown): asserts dto is PaymentBlindRoleDto {
  const leaks = findForbiddenBillingKeys(dto);
  if (leaks.length > 0) {
    throw new Error(`PAYMENT_BLIND_VIOLATION: forbidden employer billing key(s) present in scoring DTO: ${leaks.join(", ")}`);
  }
}

/**
 * Explicit allowlist projection stripping ALL employer subscription tier, fee, and paid-status
 * fields before a role reaches candidate matching or ranking.
 */
const finiteCents = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0);

export function sanitizeRoleForCandidateRanking(role: EmployerRoleWithBilling): PaymentBlindRoleDto {
  const dto: PaymentBlindRoleDto = Object.freeze({
    roleId: role.roleId,
    employerId: role.employerId,
    companyName: role.companyName,
    title: role.title,
    city: role.city,
    workMode: role.workMode,
    compMinCents: finiteCents(role.compMinCents),
    compMaxCents: finiteCents(role.compMaxCents),
    requiredSkills: Object.freeze([...role.requiredSkills]),
    niceSkills: Object.freeze([...role.niceSkills]),
    seniority: role.seniority,
    department: role.department,
    sourceAts: role.sourceAts,
    canonicalUrl: role.canonicalUrl,
    verifiedEmployer: role.verifiedEmployer,
  });
  assertPaymentBlindDto(dto);
  return dto;
}

const SENIORITY_RANK: Readonly<Record<PaymentBlindRoleDto["seniority"], number>> = {
  junior: 1,
  mid: 2,
  senior: 3,
  staff: 4,
  principal: 5,
};

/**
 * Deterministic payment-blind candidate-to-role scorer (0..10000 bps).
 * Enforces `assertPaymentBlindDto` and routes through generated `candidateRankScorePaymentBlind`.
 */
export function scoreCandidateForRole(
  candidate: CandidateScoringProfile,
  roleDto: PaymentBlindRoleDto,
): CandidateRoleScore {
  assertPaymentBlindDto(roleDto);

  const candSkills = new Set(candidate.skills.map((s) => s.trim().toLowerCase()));
  // Each distinct skill counts once: repeating a skill (in any case or padding) in the
  // intake lists must not inflate the hit ratio and buy a higher rank.
  const distinctSkills = (skills: readonly string[]) =>
    [...new Set(skills.map((s) => s.trim().toLowerCase()).filter(Boolean))];
  const req = distinctSkills(roleDto.requiredSkills);
  const nice = distinctSkills(roleDto.niceSkills);

  const reqHits = req.filter((s) => candSkills.has(s)).length;
  const niceHits = nice.filter((s) => candSkills.has(s)).length;
  const reqScore = req.length > 0 ? Math.round((reqHits / req.length) * 6_000) : 3_000;
  const niceScore = nice.length > 0 ? Math.round((niceHits / nice.length) * 1_500) : 750;

  const seniorityGap = Math.abs(SENIORITY_RANK[candidate.seniority] - SENIORITY_RANK[roleDto.seniority]);
  const seniorityScore = seniorityGap === 0 ? 1_500 : seniorityGap === 1 ? 1_000 : 250;

  const canonicalCity = (city: string): string => {
    const normalized = city.trim().toLowerCase().replace(/\s+/g, " ");
    const aliases: Record<string, string> = {
      nyc: "new york", "new york city": "new york",
      sf: "san francisco", la: "los angeles",
    };
    const knownState: Record<string, string> = {
      "new york": "ny", "san francisco": "ca", "los angeles": "ca",
    };
    if (aliases[normalized]) return aliases[normalized];
    const match = /^(.+),\s*([a-z]{2})$/.exec(normalized);
    if (!match) return normalized;
    const name = aliases[match[1]!] ?? match[1]!;
    return knownState[name] === match[2] ? name : `${name}, ${match[2]}`;
  };
  const locationMatch =
    roleDto.workMode === "remote" ||
    canonicalCity(candidate.city) === canonicalCity(roleDto.city) ||
    (candidate.acceptsRemote && roleDto.workMode === "hybrid");
  const locationScore = locationMatch ? 500 : 0;

  const compMaxCents = finiteCents(roleDto.compMaxCents);
  const compMatch = compMaxCents === 0 || compMaxCents >= finiteCents(candidate.minCompCents);
  const compScore = compMatch ? 500 : 0;

  const rawFitBps = Math.max(0, Math.min(10_000, reqScore + niceScore + seniorityScore + locationScore + compScore));
  const scoreBps = candidateRankScorePaymentBlind(rawFitBps, 0, 0);

  return {
    candidateId: candidate.candidateId,
    roleId: roleDto.roleId,
    employerId: roleDto.employerId,
    scoreBps,
  };
}

/**
 * Rank roles for a candidate strictly using sanitized payment-blind DTOs, with deterministic
 * tie-breaking by `roleId` (never employer billing tier).
 */
export function rankRolesPaymentBlind(
  candidate: CandidateScoringProfile,
  roles: readonly EmployerRoleWithBilling[],
): CandidateRoleScore[] {
  const sanitized = roles.map((r) => sanitizeRoleForCandidateRanking(r));
  return sanitized
    .map((dto) => scoreCandidateForRole(candidate, dto))
    .sort((a, b) => (b.scoreBps - a.scoreBps) || (a.roleId < b.roleId ? -1 : a.roleId > b.roleId ? 1 : 0));
}
