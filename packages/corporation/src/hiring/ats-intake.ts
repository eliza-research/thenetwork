import type { City, Clock } from "../../../core/src/index.ts";
import {
  CURATED_STARTUP_ATS_BOARDS,
  PublicAtsJobsProvider,
  type AtsBoardConfig,
} from "../../../platform/src/external-recs/career.ts";
import type { ExternalRecFetchFn } from "../../../platform/src/external-recs/types.ts";
import {
  sanitizeRoleForCandidateRanking,
  type EmployerRoleWithBilling,
  type PaymentBlindRoleDto,
} from "./ranker-guard.ts";

export { CURATED_STARTUP_ATS_BOARDS, type AtsBoardConfig };

export type SanctionedAtsSystem = "greenhouse" | "lever" | "ashby";

const SANCTIONED_ATS_SYSTEMS = new Set<string>(["greenhouse", "lever", "ashby"]);
const ATS_SLUG_RE = /^[a-z0-9_-]{1,64}$/i;

export interface AtsBoardSyncRequest {
  readonly system: string;
  readonly slug: string;
  readonly employerId?: string;
  readonly companyName?: string;
  readonly city: City;
  readonly tags?: readonly string[];
  readonly maxResults?: number;
}

export type AtsBoardSyncResult =
  | {
      readonly ok: true;
      readonly system: SanctionedAtsSystem;
      readonly slug: string;
      readonly roles: readonly EmployerRoleWithBilling[];
      readonly paymentBlindRoles: readonly PaymentBlindRoleDto[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
    };

export function validateSanctionedAtsBoard(
  system: string,
  slug: string,
): { ok: true; system: SanctionedAtsSystem; slug: string } | { ok: false; code: string; reason: string } {
  const normSys = system.trim().toLowerCase();
  const normSlug = slug.trim().toLowerCase();
  if (!SANCTIONED_ATS_SYSTEMS.has(normSys)) {
    return {
      ok: false,
      code: "UNSANCTIONED_ATS_PROVIDER",
      reason: `ATS system '${system}' is prohibited; only official Greenhouse, Lever, and Ashby JSON boards are sanctioned.`,
    };
  }
  if (!ATS_SLUG_RE.test(normSlug)) {
    return {
      ok: false,
      code: "INVALID_ATS_BOARD_SLUG",
      reason: `ATS board slug '${slug}' must match /^[a-z0-9_-]{1,64}$/i (no URLs or traversal).`,
    };
  }
  return { ok: true, system: normSys as SanctionedAtsSystem, slug: normSlug };
}

const NEGATED_WORK_MODE_RE =
  /\b(?:not\s+open\s+to\s+(?:fully\s+|100%\s+)?|(?:not|no|never)(?:\s+longer)?\s+(?:a\s+|an\s+|fully\s+|100%\s+)?|non[- ])(?:remote|hybrid)(?:\s*(?:\/|or|nor)\s*(?:remote|hybrid))*\b|\b(?:remote|hybrid)(?:\s*(?:\/|or|nor|and)\s*(?:remote|hybrid))*(?:\s+(?:work|role|roles|position|positions|option|options))?\s+(?:(?:is|are)\s+(?:not|no\s+longer)|(?:isn['’]t|aren['’]t))\s+(?:available|possible|offered|allowed|supported|an\s+option)\b|\b(?:don['’]t|do\s+not|doesn['’]t|does\s+not|cannot|can['’]t)\s+(?:offer|support|allow|provide)\s+(?:fully\s+)?(?:remote|hybrid)(?:\s*(?:\/|or|nor)\s*(?:remote|hybrid))*\b|\b(?:remote|hybrid)(?:\s*(?:\/|or|nor)\s*(?:remote|hybrid))*\s*:\s*(?:no|false|none|n\/a)\b/gi;

export function inferWorkMode(tags: readonly string[], summary: string): "onsite" | "hybrid" | "remote" {
  const lowerSummary = summary.toLowerCase();
  const cleanSummary = lowerSummary.replace(NEGATED_WORK_MODE_RE, " ");
  const summaryHasRemote = /\bremote\b/.test(cleanSummary);
  const summaryHasHybrid = /\bhybrid\b/.test(cleanSummary);
  const remoteRefused = /\bremote\b/.test(lowerSummary) && !summaryHasRemote;
  const hybridRefused = /\bhybrid\b/.test(lowerSummary) && !summaryHasHybrid;

  const normalizedTags = new Set(tags.map((t) => t.trim().toLowerCase()));
  const tagHasRemote =
    (normalizedTags.has("work_mode:remote") ||
      normalizedTags.has("work_mode:remote_only") ||
      normalizedTags.has("remote")) &&
    !remoteRefused;
  const tagHasHybrid =
    (normalizedTags.has("work_mode:hybrid") || normalizedTags.has("hybrid")) && !hybridRefused;
  const tagHasOnsite =
    normalizedTags.has("work_mode:onsite") ||
    normalizedTags.has("work_mode:in_person") ||
    normalizedTags.has("work_mode:in_person_only");

  if (tagHasOnsite && !tagHasRemote && !tagHasHybrid) return "onsite";
  if (tagHasHybrid && !tagHasRemote) return "hybrid";
  if (tagHasRemote) return "remote";
  if (summaryHasRemote) return "remote";
  if (summaryHasHybrid) return "hybrid";
  return "onsite";
}

function inferSeniority(title: string): EmployerRoleWithBilling["seniority"] {
  const lower = title.toLowerCase();
  if (/\bprincipal\b/.test(lower)) return "principal";
  if (/\bstaff\b/.test(lower)) return "staff";
  if (/\bsenior\b|\bsr\.?\b/.test(lower)) return "senior";
  if (/\bjunior\b|\bentry\b|\bnew grad\b/.test(lower)) return "junior";
  return "mid";
}

/**
 * Sanctioned ATS role intake adapter reusing `PublicAtsJobsProvider` (Greenhouse / Lever / Ashby).
 * Performs zero unauthorized scraping and projects every role through `sanitizeRoleForCandidateRanking`.
 */
export class SanctionedAtsIntakeAdapter {
  private readonly clock: Clock;
  private readonly fetchImpl?: ExternalRecFetchFn;
  private readonly env: Record<string, string | undefined>;
  private readonly allowLiveNetwork: boolean;

  constructor(opts: {
    clock: Clock;
    fetchImpl?: ExternalRecFetchFn;
    env?: Record<string, string | undefined>;
    allowLiveNetwork?: boolean;
  }) {
    this.clock = opts.clock;
    this.fetchImpl = opts.fetchImpl;
    this.env = opts.env ?? {};
    this.allowLiveNetwork = opts.allowLiveNetwork ?? false;
  }

  async syncBoard(input: AtsBoardSyncRequest): Promise<AtsBoardSyncResult> {
    const check = validateSanctionedAtsBoard(input.system, input.slug);
    if (!check.ok) return check;

    const board: AtsBoardConfig = {
      system: check.system,
      slug: check.slug,
      companyName: input.companyName ?? check.slug,
      cities: [input.city],
    };

    const provider = new PublicAtsJobsProvider([board]);
    const res = await provider.fetchCandidates(
      {
        city: input.city,
        domain: "business",
        kind: "ExtJobOrGig",
        publicTags: [...(input.tags ?? [])],
        audienceCeiling: "AudienceAdult18",
        limit: Math.max(1, Math.min(50, Math.trunc(input.maxResults ?? 20))),
      },
      {
        clock: this.clock,
        env: this.env,
        fetchImpl: this.fetchImpl,
        timeoutMs: 8_000,
        maxResponseBytes: 512_000,
        userAgent: "NetworkTalent-ATS-Intake/1.0",
        allowLiveNetwork: this.allowLiveNetwork || Boolean(this.fetchImpl),
      },
    );

    if (!res.ok) {
      return {
        ok: false,
        code: res.captchaOrBlockDetected ? "ATS_BLOCKED_OR_CAPTCHA" : "ATS_SYNC_FAILED",
        reason: `Sanctioned ${check.system} board '${check.slug}' sync failed (${res.errorReason ?? `http_${res.status}`}).`,
      };
    }

    const employerId = input.employerId ?? `emp_${check.system}_${check.slug}`;
    const companyName = input.companyName ?? check.slug;

    const roles: EmployerRoleWithBilling[] = res.candidates.map((cand) => {
      const tags = cand.tags ?? [];
      const skills = tags
        .filter((t) => t.startsWith("skill:"))
        .map((t) => t.slice("skill:".length));
      const deptTag = tags.find((t) => t.startsWith("job_type:"))?.slice("job_type:".length) ?? "engineering";
      const compCents = cand.priceCents ?? 0;

      return {
        roleId: `role_${check.system}_${cand.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
        employerId,
        companyName: cand.venue ?? companyName,
        title: cand.title,
        city: input.city,
        workMode: inferWorkMode(tags, `${cand.title} ${cand.summary}`),
        compMinCents: compCents,
        compMaxCents: compCents,
        requiredSkills: skills.length > 0 ? skills : ["software_eng"],
        niceSkills: [],
        seniority: inferSeniority(cand.title),
        department: deptTag,
        sourceAts: check.system,
        canonicalUrl: cand.url,
        verifiedEmployer: true,
        // Organic ATS sync roles always start unpaid ($0) and remain equally eligible in shortlists.
        billingKind: "BillingOrganicUnpaid",
        monthlySaasCents: 0,
        placementFeeCents: 0,
        placementFeeBps: 0,
        isPaidEmployer: false,
      };
    });

    const paymentBlindRoles = roles.map((r) => sanitizeRoleForCandidateRanking(r));
    return {
      ok: true,
      system: check.system,
      slug: check.slug,
      roles,
      paymentBlindRoles,
    };
  }
}
