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

function inferWorkMode(tags: readonly string[], summary: string): "onsite" | "hybrid" | "remote" {
  const text = `${tags.join(" ")} ${summary}`.toLowerCase();
  if (text.includes("work_mode:remote") || /\bremote\b/.test(text)) return "remote";
  if (text.includes("work_mode:hybrid") || /\bhybrid\b/.test(text)) return "hybrid";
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
        limit: Number.isFinite(input.maxResults) ? Math.max(1, Math.min(50, Math.trunc(input.maxResults!))) : 20,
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

    const employerId = input.employerId?.trim() || `emp_${check.system}_${check.slug}`;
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
        workMode: inferWorkMode(tags, cand.summary),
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

    // Distinct jobs can sanitise to the same role id ("a/b" and "a_b"):
    // de-duplicate exact repeats, but disambiguate colliding ids instead
    // of dropping a real role. Suffixes are assigned in canonical-URL
    // order so a re-sync in a different order keeps the same ids.
    const seenUrls = new Set<string>();
    const distinctRoles = roles.filter((r) => {
      if (seenUrls.has(r.canonicalUrl)) return false;
      seenUrls.add(r.canonicalUrl);
      return true;
    });
    const byRoleId = new Map<string, EmployerRoleWithBilling[]>();
    for (const role of distinctRoles) {
      const group = byRoleId.get(role.roleId) ?? [];
      group.push(role);
      byRoleId.set(role.roleId, group);
    }
    const uniqueRoles = distinctRoles.map((role) => {
      const group = byRoleId.get(role.roleId)!;
      if (group.length === 1) return role;
      const rank = [...group].sort((a, b) => (a.canonicalUrl < b.canonicalUrl ? -1 : 1)).indexOf(role);
      return rank === 0 ? role : { ...role, roleId: `${role.roleId}_${rank + 1}` };
    });
    const paymentBlindRoles = uniqueRoles.map((r) => sanitizeRoleForCandidateRanking(r));
    return {
      ok: true,
      system: check.system,
      slug: check.slug,
      roles: uniqueRoles,
      paymentBlindRoles,
    };
  }
}
