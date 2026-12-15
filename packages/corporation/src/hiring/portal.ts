import type { City } from "../../../core/src/index.ts";
import { SanctionedAtsIntakeAdapter } from "./ats-intake.ts";
import {
  assertEnterpriseSenderIsolation,
  HiringComplianceEngine,
  NTWRK_WORK_BRAND_NAME,
  NTWRK_WORK_DOMAIN,
  NTWRK_WORK_SENDER_BRAND,
  type BillingKind,
  type GroupSelectionSample,
  type HiringSenderBrand,
} from "./engine.ts";
import type { EmployerRoleWithBilling } from "./ranker-guard.ts";

export interface NtwrkWorkPortalOptions {
  readonly basePath?: string;
  readonly atsAdapter?: SanctionedAtsIntakeAdapter;
}

export interface NtwrkWorkRouteResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
}

/**
 * Pure request handler for the `ntwrk.work` / `Network Talent` enterprise employer portal.
 * Strictly separated from consumer `peon.biz` branding and firewalled from `slop.date` (`BrandSlop`).
 */
export async function handleNtwrkWorkPortalRequest(
  engine: HiringComplianceEngine,
  input: {
    readonly method: string;
    readonly path: string;
    readonly headers?: Record<string, string | undefined>;
    readonly body?: unknown;
  },
  opts: NtwrkWorkPortalOptions = {},
): Promise<NtwrkWorkRouteResult | null> {
  const basePath = (opts.basePath ?? "/ntwrk-work").replace(/\/+$/, "");
  const cleanPath = input.path.split("?")[0]!.replace(/\/+$/, "") || "/";
  if (cleanPath !== basePath && !cleanPath.startsWith(`${basePath}/`)) {
    return null;
  }
  const sub = cleanPath.slice(basePath.length) || "/";
  const method = input.method.toUpperCase();

  // Brand firewall on Origin / Host / X-Sender-Domain headers: never allow slop.date into ntwrk.work
  const senderHeader = Object.entries(input.headers ?? {})
    .filter(([name]) => ["x-sender-domain", "origin"].includes(name.toLowerCase()))
    .map(([, value]) => value ?? "")
    .join(" ");
  const headerFirewall = assertEnterpriseSenderIsolation(NTWRK_WORK_SENDER_BRAND, senderHeader);
  if (!headerFirewall.ok) {
    return {
      status: 403,
      body: { ok: false, code: headerFirewall.code, error: headerFirewall.reason },
    };
  }

  // GET /info — enterprise portal metadata & compliance posture
  if ((sub === "/" || sub === "/info") && method === "GET") {
    const st = engine.getState();
    return {
      status: 200,
      body: {
        ok: true,
        brand: NTWRK_WORK_BRAND_NAME,
        domain: NTWRK_WORK_DOMAIN,
        senderBrand: NTWRK_WORK_SENDER_BRAND,
        isolatedFromConsumerBrands: ["slop.date", "peon.biz", "friends.help"],
        compliancePhase: st.phase,
        nyDcwpLicenseVerified: st.nyDcwpLicenseVerified,
        ll144AuditCurrent: st.ll144AuditCurrent,
        impactRatioBps: st.impactRatioBps,
        candidateFeeCents: 0,
        paymentBlindRanker: true,
        adultOnlyFloor: 18,
      },
    };
  }

  // GET /roles — payment-blind role catalog (zero billing fields exposed)
  if (sub === "/roles" && method === "GET") {
    return {
      status: 200,
      body: {
        ok: true,
        brand: NTWRK_WORK_BRAND_NAME,
        roles: engine.listPaymentBlindRoles(),
      },
    };
  }

  // GET /compliance/ll144-audit — anonymized annual bias-audit export bundle
  if (sub === "/compliance/ll144-audit" && method === "GET") {
    return {
      status: 200,
      body: {
        ok: true,
        bundle: engine.exportLl144BiasAuditBundle(),
      },
    };
  }

  const body = isObject(input.body) ? input.body : {};

  // POST /employers/intake — verified enterprise role intake (billing fields stripped before ranking)
  if (sub === "/employers/intake" && method === "POST") {
    const senderBrand = (asString(body.senderBrand, NTWRK_WORK_SENDER_BRAND) as HiringSenderBrand);
    const senderDomain = asString(body.senderDomain);
    const workModeRaw = asString(body.workMode, "hybrid");
    const workMode: EmployerRoleWithBilling["workMode"] =
      workModeRaw === "onsite" || workModeRaw === "remote" ? workModeRaw : "hybrid";
    const seniorityRaw = asString(body.seniority, "senior");
    const seniority: EmployerRoleWithBilling["seniority"] =
      seniorityRaw === "junior" ||
      seniorityRaw === "mid" ||
      seniorityRaw === "staff" ||
      seniorityRaw === "principal"
        ? seniorityRaw
        : "senior";

    const role: EmployerRoleWithBilling = {
      roleId: asString(body.roleId),
      employerId: asString(body.employerId),
      companyName: asString(body.companyName),
      title: asString(body.title),
      city: asString(body.city, "nyc"),
      workMode,
      compMinCents: asNumber(body.compMinCents, 0),
      compMaxCents: asNumber(body.compMaxCents, 0),
      requiredSkills: asStringArray(body.requiredSkills),
      niceSkills: asStringArray(body.niceSkills),
      seniority,
      department: asString(body.department, "engineering"),
      sourceAts: "direct_intake",
      canonicalUrl: asString(body.canonicalUrl, `https://${NTWRK_WORK_DOMAIN}/roles/${encodeURIComponent(asString(body.roleId, "role"))}`),
      verifiedEmployer: body.verifiedEmployer !== false,
      billingKind: (asString(body.billingKind, "BillingOrganicUnpaid") as BillingKind),
      monthlySaasCents: asNumber(body.monthlySaasCents, 0),
      placementFeeCents: asNumber(body.placementFeeCents, 0),
      placementFeeBps: asNumber(body.placementFeeBps, 0),
      isPaidEmployer: body.isPaidEmployer === true,
      ...(asString(body.stripeSubscriptionId) ? { stripeSubscriptionId: asString(body.stripeSubscriptionId) } : {}),
    };

    const res = engine.intakeEmployerRole(role, { senderBrand, senderDomain });
    if (!res.ok) {
      const status = res.code === "BRAND_ISOLATION_VIOLATION" ? 403 : 400;
      return { status, body: { ok: false, code: res.code, error: res.reason } };
    }
    return {
      status: 201,
      body: {
        ok: true,
        brand: NTWRK_WORK_BRAND_NAME,
        paymentBlindRole: res.paymentBlindDto,
      },
    };
  }

  // POST /employers/billing — Phase 1A flat SaaS ($299-$999/mo) / Phase 1B licensed placement gate
  if (sub === "/employers/billing" && method === "POST") {
    const senderBrand = (asString(body.senderBrand, NTWRK_WORK_SENDER_BRAND) as HiringSenderBrand);
    const res = engine.billEmployer({
      invoiceId: asString(body.invoiceId) || undefined,
      employerId: asString(body.employerId),
      employerName: asString(body.employerName),
      kind: asString(body.kind, "BillingFlatSaas") as BillingKind,
      amountCents: asNumber(body.amountCents, 0),
      feeBps: asNumber(body.feeBps, 0),
      senderBrand,
      senderDomain: asString(body.senderDomain) || undefined,
    });
    if (!res.ok) {
      const status =
        res.code === "BRAND_ISOLATION_VIOLATION" || res.code === "NY_GBL_ART11_UNLICENSED_PLACEMENT"
          ? 403
          : 400;
      return { status, body: { ok: false, code: res.code, error: res.reason, phase: res.state.phase } };
    }
    return { status: 201, body: { ok: true, invoice: res.invoice, phase: res.state.phase } };
  }

  // POST /ats/sync — sanctioned Greenhouse / Lever / Ashby board intake
  if (sub === "/ats/sync" && method === "POST") {
    if (!opts.atsAdapter) {
      return {
        status: 503,
        body: { ok: false, code: "ATS_ADAPTER_NOT_CONFIGURED", error: "Sanctioned ATS adapter is not configured." },
      };
    }
    const syncRes = await opts.atsAdapter.syncBoard({
      system: asString(body.system),
      slug: asString(body.slug),
      employerId: asString(body.employerId) || undefined,
      companyName: asString(body.companyName) || undefined,
      city: (asString(body.city, "nyc") as City),
      tags: asStringArray(body.tags),
      maxResults: asNumber(body.maxResults, 20),
    });
    if (!syncRes.ok) {
      return { status: 400, body: { ok: false, code: syncRes.code, error: syncRes.reason } };
    }
    for (const role of syncRes.roles) {
      engine.intakeEmployerRole(role);
    }
    return {
      status: 200,
      body: {
        ok: true,
        system: syncRes.system,
        slug: syncRes.slug,
        importedCount: syncRes.paymentBlindRoles.length,
        paymentBlindRoles: syncRes.paymentBlindRoles,
      },
    };
  }

  // POST /candidates/notice — deliver mandatory 10-business-day LL 144 AEDT notice (18+ adult-only)
  if (sub === "/candidates/notice" && method === "POST") {
    const senderBrand = (asString(body.senderBrand, NTWRK_WORK_SENDER_BRAND) as HiringSenderBrand);
    const jurRaw = asString(body.jurisdiction, "nyc");
    const jurisdiction = jurRaw === "co" || jurRaw === "us_other" ? jurRaw : "nyc";
    const res = engine.deliverCandidateAedtNotice({
      candidateId: asString(body.candidateId),
      candidateAge: asNumber(body.candidateAge, 0),
      senderBrand,
      senderDomain: asString(body.senderDomain) || undefined,
      jurisdiction,
    });
    if (!res.ok) {
      const status =
        res.code === "MINOR_HIRING_PROHIBITED" ||
        res.code === "AGE_CONFLICT_BLOCKED" ||
        res.code === "BRAND_ISOLATION_VIOLATION"
          ? 403
          : 400;
      return { status, body: { ok: false, code: res.code, error: res.reason } };
    }
    return { status: 201, body: { ok: true, notice: res.notice } };
  }

  // POST /candidates/opt-out — one-tap human-alternative review opt-out
  if (sub === "/candidates/opt-out" && method === "POST") {
    const res = engine.requestHumanAlternative(asString(body.candidateId));
    if (!res.ok) {
      return { status: 400, body: { ok: false, code: res.code, error: res.reason } };
    }
    return { status: 200, body: { ok: true, notice: res.notice } };
  }

  // POST /compliance/ll144-audit — record annual independent bias audit samples
  if (sub === "/compliance/ll144-audit" && method === "POST") {
    const rawSamples = Array.isArray(body.samples) ? body.samples : [];
    if (rawSamples.some((sample) =>
      !isObject(sample) || typeof sample.groupLabel !== "string" || sample.groupLabel.trim() === "" ||
      !Number.isSafeInteger(sample.assessedCount) || !Number.isSafeInteger(sample.selectedCount) ||
      (sample.assessedCount as number) <= 0 || (sample.selectedCount as number) < 0 ||
      (sample.selectedCount as number) > (sample.assessedCount as number))) {
      return {
        status: 400,
        body: { ok: false, code: "INVALID_LL144_AUDIT", error: "each demographic selection sample must be an object with a non-empty groupLabel and integer counts (assessedCount > 0, 0 <= selectedCount <= assessedCount)." },
      };
    }
    const samples = rawSamples as GroupSelectionSample[];
    const res = engine.recordLl144AuditFromSamples({
      auditorName: asString(body.auditorName, "Independent Bias Auditor"),
      samples,
      auditCurrent: body.auditCurrent !== false,
    });
    if (!res.ok) {
      return { status: 400, body: { ok: false, code: res.code, error: res.reason } };
    }
    return { status: 201, body: { ok: true, audit: res.audit, phase: res.state.phase } };
  }

  return {
    status: 404,
    body: { ok: false, code: "NOT_FOUND", error: `Unknown ntwrk.work route ${method} ${sub}` },
  };
}
