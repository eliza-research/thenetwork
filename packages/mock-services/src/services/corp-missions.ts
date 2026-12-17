/**
 * Corp Real-World Mission Proof-of-Promotion & Boost Verification Digital Twin.
 *
 * Routes under /mock/corp/missions/*:
 * - POST /mock/corp/missions/campaigns        Create mission campaign (FTC Part 465 gate, tier1_payout_cents = 0, micro-boost cap)
 * - GET  /mock/corp/missions/campaigns        List campaigns (supports limit/cursor pagination)
 * - POST /mock/corp/missions/proofs           Submit serialized QR/nonce/media-hash proof (dedup, VoIP rejection, FTC Part 465, tier1=0)
 * - GET  /mock/corp/missions/proofs           List proofs (supports limit/cursor pagination)
 * - GET  /mock/corp/missions/proofs/:id       Get proof detail
 * - POST /mock/corp/missions/proofs/:id/vest  Evaluate 4-tier retention vesting (T1=$0, D7, D14, D30)
 * - POST /mock/corp/missions/boosts           Record Bandit micro-boost spend with hard per-campaign (incl. unknown campaignId) & Clock-day rolling daily cap
 * - GET  /mock/corp/missions/boosts           List recorded boosts (supports limit/cursor pagination)
 */

import { ADULT_AGE } from "@thenetwork/core";
import {
  beginCorpIdempotency,
  emitCorpWebhook,
  paginateCorpList,
} from "../corp-helpers.ts";
import {
  jsonResponse,
  numField,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  CorpMissionBoostRecord,
  CorpMissionCampaignRecord,
  CorpMissionProofRecord,
  MockSessionState,
} from "../state.ts";

const DEFAULT_MICRO_BOOST_CAP_CENTS = 5_000;
const MS_PER_UTC_DAY = 86_400_000;
const VOIP_LINE_TYPES = new Set(["voip", "virtual", "google_voice", "burner", "toll_free"]);
const FTC_SENTIMENT_RE = /(must be positive|only 5[- ]?star|positive review required|favorable sentiment required|no negative reviews)/i;
const CA_CITIES = new Set(["sf", "san francisco", "la", "los angeles", "sd", "san diego", "sj", "san jose", "oakland", "sacramento", "berkeley", "palo alto", "santa monica", "vacaville", "fairfield", "ca", "california"]);
const US_STATE_CODES = new Set(["al","ak","az","ar","ca","co","ct","de","fl","ga","hi","id","il","in","ia","ks","ky","la","me","md","ma","mi","mn","ms","mo","mt","ne","nv","nh","nj","nm","ny","nc","nd","oh","ok","or","pa","ri","sc","sd","tn","tx","ut","vt","va","wa","wv","wi","wy","dc"]);

export function isCaCity(city: string): boolean {
  const n = city.trim().toLowerCase().replace(/[\s_-]+/g, " ").replace(/\s*,\s*/g, ", ");
  if (!n) return false;
  const suffix = /(?:,| )([a-z]{2})$/.exec(n);
  if (suffix && US_STATE_CODES.has(suffix[1]!)) return suffix[1] === "ca";
  return CA_CITIES.has(n) || /, ca$|\bcalifornia\b/.test(n);
}

function violatesFtcPart465(body: Record<string, unknown>): string | null {
  if (body.requirePositiveSentiment === true) {
    return "Compensation conditioned on positive sentiment violates FTC Part 465 (16 CFR Part 465).";
  }
  const sentimentCondition = strField(body, "sentimentCondition").trim().toLowerCase();
  if (sentimentCondition && sentimentCondition !== "none" && sentimentCondition !== "honest_disclosure_only") {
    return `Sentiment condition '${sentimentCondition}' violates FTC Part 465 (16 CFR Part 465).`;
  }
  const rulesText = `${strField(body, "rules")} ${strField(body, "brief")} ${strField(body, "prompt")}`;
  if (FTC_SENTIMENT_RE.test(rulesText)) {
    return "Mission rules demanding positive sentiment or 5-star ratings violate FTC Part 465.";
  }
  return null;
}

function syncDailyBoostDay(st: MockSessionState["corp"]["missions"], nowMs: number): void {
  const currentDayKey = Math.floor(nowMs / MS_PER_UTC_DAY);
  if (currentDayKey !== st.boostDayKey) {
    st.boostDayKey = currentDayKey;
    st.dailyBoostSpentCents = 0;
  }
}

export function summarizeCorpMissionsState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.missions;
  return {
    campaigns: [...st.campaigns.values()],
    proofs: [...st.proofs.values()],
    boosts: st.boosts,
    dailyBoostSpentCents: st.dailyBoostSpentCents,
    boostDayKey: st.boostDayKey,
    totalBoostSpentCents: st.totalBoostSpentCents,
    dailyBoostCapCents: st.dailyBoostCapCents,
  };
}

export async function handleCorpMissionsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/missions")) return null;

  const sub = path.slice("/mock/corp/missions".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.missions;
  syncDailyBoostDay(st, nowMs);

  // ---- Campaigns ----
  if (sub === "/campaigns" && method === "GET") {
    const page = paginateCorpList([...st.campaigns.values()], url);
    return {
      service: "corp_missions",
      response: jsonResponse({
        ok: true,
        campaigns: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/campaigns" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_missions", req, path, body);
    if (idem.hit) return idem.hit;

    if (body.allowMinors === true) {
      const errBody = { ok: false, code: "MINOR_MISSION_PROHIBITED", error: "Paid promotion missions are strictly adult-only." };
      idem.save(403, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 403),
      };
    }

    const ftcViolation = violatesFtcPart465(body);
    if (ftcViolation) {
      const errBody = { ok: false, code: "FTC_PART_465", error: ftcViolation };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "FTC_PART_465" },
      };
    }

    const campaignCity = strField(body, "city", "nyc");
    const payoutRail = strField(body, "payoutRail", "stripe_connect_usd").trim().toLowerCase();
    if (payoutRail === "slop_cash" || payoutRail === "slopcashrail") {
      const errBody = {
        ok: false,
        code: "SLOP_CASH_FORBIDDEN",
        error: "Consumer growth missions must use Stripe Connect USD and never slop.cash.",
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    if (isCaCity(campaignCity) && body.w2AgencyRouted !== true) {
      const errBody = {
        ok: false,
        code: "CA_AB5_W2_AGENCY_REQUIRED",
        error: `California mission in '${campaignCity}' requires W-2 agency routing (CA AB 5).`,
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    const requestedTier1 = numField(body, "tier1_payout_cents", numField(body, "tier1PayoutCents", 0));
    if (requestedTier1 !== 0) {
      const errBody = {
        ok: false,
        code: "TIER1_PAYOUT_MUST_BE_ZERO",
        error: "Anti-Sybil 4-tier retention vesting requires tier1_payout_cents = 0.",
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    const microBoostCapCents = Math.round(numField(body, "microBoostCapCents", DEFAULT_MICRO_BOOST_CAP_CENTS));
    if (microBoostCapCents <= 0 || microBoostCapCents > st.dailyBoostCapCents) {
      const errBody = {
        ok: false,
        code: "BANDIT_BOOST_CAP_EXCEEDED",
        error: `microBoostCapCents (${microBoostCapCents}c) exceeds daily Bandit cap (${st.dailyBoostCapCents}c).`,
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    const id = ctx.registry.nextId(ctx.state, "msn_cmp");
    const campaign: CorpMissionCampaignRecord = {
      id,
      title: strField(body, "title", "NYC Neighborhood Poster Drop"),
      city: strField(body, "city", "nyc"),
      kind: strField(body, "kind", "poster_drop"),
      tier1_payout_cents: 0,
      tier2_d7_cents: Math.max(0, Math.round(numField(body, "tier2_d7_cents", 500))),
      tier3_d14_cents: Math.max(0, Math.round(numField(body, "tier3_d14_cents", 1_000))),
      tier4_d30_cents: Math.max(0, Math.round(numField(body, "tier4_d30_cents", 1_500))),
      microBoostCapCents,
      boostSpentCents: 0,
      createdAtMs: nowMs,
    };
    st.campaigns.set(id, campaign);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_missions", "campaign.created", {
      campaignId: id,
      microBoostCapCents,
    });
    const okBody = { ok: true, campaign };
    idem.save(201, okBody);
    return {
      service: "corp_missions",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, microBoostCapCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Proofs ----
  if (sub === "/proofs" && method === "GET") {
    const page = paginateCorpList([...st.proofs.values()], url);
    return {
      service: "corp_missions",
      response: jsonResponse({
        ok: true,
        proofs: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/proofs" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_missions", req, path, body);
    if (idem.hit) return idem.hit;

    // 1. FTC Part 465 check.
    const ftcViolation = violatesFtcPart465(body);
    if (ftcViolation) {
      const errBody = { ok: false, code: "FTC_PART_465", error: ftcViolation };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "FTC_PART_465" },
      };
    }

    // 2. Adult-only check.
    const promoterAge = typeof body.promoterAge === "number" ? body.promoterAge : ADULT_AGE;
    if (promoterAge < ADULT_AGE) {
      const errBody = { ok: false, code: "MINOR_MISSION_PROHIBITED", error: "Minors cannot participate in paid growth missions." };
      idem.save(403, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 403),
      };
    }

    // 3. VoIP phone rejection.
    const phoneLineType = strField(body, "phoneLineType", "mobile").trim().toLowerCase();
    const phoneNumber = strField(body, "phoneNumber", "+12125550199").trim();
    if (
      body.isVoip === true ||
      VOIP_LINE_TYPES.has(phoneLineType) ||
      phoneNumber.startsWith("+1555999")
    ) {
      const errBody = {
        ok: false,
        code: "VOIP_PHONE_REJECTED",
        error: `Phone line type '${phoneLineType || "voip"}' is rejected by anti-Sybil verification.`,
      };
      idem.save(403, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "VOIP_PHONE_REJECTED" },
      };
    }

    // 4. Tier 1 payout & photo-only invariant check.
    const proofKind = strField(body, "proofKind", "irl_checkin").trim().toLowerCase();
    if (proofKind === "photo_only" || proofKind === "proofphotoonly") {
      const errBody = {
        ok: false,
        code: "PHOTO_ONLY_ZERO_PAYOUT",
        payoutCents: 0,
        error: "Photo-only placement proofs yield $0 cash payout; verified T2 IRL check-in or T3 cleared invoice + DTMF callback is required.",
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "PHOTO_ONLY_ZERO_PAYOUT", payoutCents: 0 },
      };
    }

    const campaignCity = strField(body, "city", "nyc");
    const payoutRail = strField(body, "payoutRail", "stripe_connect_usd").trim().toLowerCase();
    if (payoutRail === "slop_cash" || payoutRail === "slopcashrail") {
      const errBody = {
        ok: false,
        code: "SLOP_CASH_FORBIDDEN",
        error: "Consumer growth missions must use Stripe Connect USD and never slop.cash.",
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    if (isCaCity(campaignCity) && body.w2AgencyRouted !== true) {
      const errBody = {
        ok: false,
        code: "CA_AB5_W2_AGENCY_REQUIRED",
        error: `California mission in '${campaignCity}' requires W-2 agency routing (CA AB 5).`,
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    const requestedTier1 = numField(body, "tier1_payout_cents", numField(body, "tier1PayoutCents", 0));
    if (requestedTier1 !== 0) {
      const errBody = {
        ok: false,
        code: "TIER1_PAYOUT_MUST_BE_ZERO",
        error: "Tier 1 signup/scan payout must be 0 cents (tier1_payout_cents = 0).",
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    // 5. Serialized QR / nonce / media-hash deduplication.
    const qrCode = strField(body, "qrCode").trim();
    const nonce = strField(body, "nonce").trim();
    const mediaHash = strField(body, "mediaHash").trim();
    if (!qrCode || !nonce || !mediaHash) {
      const errBody = { ok: false, code: "MISSING_PROOF_ARTIFACTS", error: "qrCode, nonce, and mediaHash are all required." };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    const duplicates: string[] = [];
    if (st.seenQrCodes.has(qrCode)) duplicates.push("qrCode");
    if (st.seenNonces.has(nonce)) duplicates.push("nonce");
    if (st.seenMediaHashes.has(mediaHash)) duplicates.push("mediaHash");
    if (duplicates.length > 0) {
      const errBody = {
        ok: false,
        code: "DUPLICATE_PROOF_ARTIFACT",
        duplicates,
        error: `Duplicate mission proof artifact(s) rejected: ${duplicates.join(", ")}`,
      };
      idem.save(409, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 409),
        responseSummary: { code: "DUPLICATE_PROOF_ARTIFACT", duplicates },
      };
    }

    const campaignId = strField(body, "campaignId").trim();
    const campaign = campaignId ? st.campaigns.get(campaignId) : undefined;

    st.seenQrCodes.add(qrCode);
    st.seenNonces.add(nonce);
    st.seenMediaHashes.add(mediaHash);

    const id = ctx.registry.nextId(ctx.state, "msn_prf");
    const proof: CorpMissionProofRecord = {
      id,
      campaignId: campaign?.id ?? (campaignId || "default_campaign"),
      promoterId: strField(body, "promoterId", "promoter_adult"),
      phoneNumber,
      phoneLineType: phoneLineType === "landline" ? "landline" : "mobile",
      qrCode,
      nonce,
      mediaHash,
      tier1_payout_cents: 0,
      tier2_d7_cents: campaign?.tier2_d7_cents ?? Math.max(0, Math.round(numField(body, "tier2_d7_cents", 500))),
      tier3_d14_cents: campaign?.tier3_d14_cents ?? Math.max(0, Math.round(numField(body, "tier3_d14_cents", 1_000))),
      tier4_d30_cents: campaign?.tier4_d30_cents ?? Math.max(0, Math.round(numField(body, "tier4_d30_cents", 1_500))),
      currentTier: 1,
      vestedCents: 0,
      status: "verified_t1",
      submittedAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.proofs.set(id, proof);

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_missions", "proof.verified", {
      proofId: id,
      campaignId: proof.campaignId,
      tier1_payout_cents: 0,
    });
    const okBody = { ok: true, proof };
    idem.save(201, okBody);
    return {
      service: "corp_missions",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, tier1_payout_cents: 0, vestedCents: 0 },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const proofGet = /^\/proofs\/([^/]+)$/.exec(sub);
  if (proofGet && method === "GET") {
    const id = decodeURIComponent(proofGet[1]!);
    const proof = st.proofs.get(id);
    if (!proof) {
      return {
        service: "corp_missions",
        response: jsonResponse({ ok: false, code: "PROOF_NOT_FOUND", error: `Unknown proof ${id}` }, 404),
      };
    }
    return {
      service: "corp_missions",
      response: jsonResponse({ ok: true, proof }),
    };
  }

  const vestMatch = /^\/proofs\/([^/]+)\/vest$/.exec(sub);
  if (vestMatch && method === "POST") {
    const id = decodeURIComponent(vestMatch[1]!);
    const proof = st.proofs.get(id);
    if (!proof) {
      return {
        service: "corp_missions",
        response: jsonResponse({ ok: false, code: "PROOF_NOT_FOUND", error: `Unknown proof ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_missions", req, path, body);
    if (idem.hit) return idem.hit;

    const retained = body.retained !== false;
    const explicitDays = numField(body, "retentionDays", -1);
    const retentionDays = explicitDays >= 0
      ? explicitDays
      : Math.floor(Math.max(0, nowMs - proof.submittedAtMs) / MS_PER_UTC_DAY);

    const targetTier = !retained || retentionDays < 7 ? 1 : retentionDays < 14 ? 2 : retentionDays < 30 ? 3 : 4;
    if (targetTier < proof.currentTier) {
      const errBody = {
        ok: false,
        code: "VESTING_REGRESSION",
        error: `Proof already vested at tier ${proof.currentTier}; a later evaluation cannot un-vest it to tier ${targetTier}.`,
        proof,
      };
      idem.save(409, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 409),
        responseSummary: { id, currentTier: proof.currentTier, targetTier },
      };
    }

    if (!retained || retentionDays < 7) {
      proof.currentTier = 1;
      proof.vestedCents = 0;
      proof.status = "verified_t1";
    } else if (retentionDays < 14) {
      proof.currentTier = 2;
      proof.vestedCents = proof.tier2_d7_cents;
      proof.status = "vested_t2";
    } else if (retentionDays < 30) {
      proof.currentTier = 3;
      proof.vestedCents = proof.tier2_d7_cents + proof.tier3_d14_cents;
      proof.status = "vested_t3";
    } else {
      proof.currentTier = 4;
      proof.vestedCents = proof.tier2_d7_cents + proof.tier3_d14_cents + proof.tier4_d30_cents;
      proof.status = "vested_t4";
    }
    proof.updatedAtMs = nowMs;

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_missions", "proof.vested", {
      proofId: id,
      currentTier: proof.currentTier,
      vestedCents: proof.vestedCents,
    });
    const okBody = { ok: true, retentionDays, retained, proof };
    idem.save(200, okBody);
    return {
      service: "corp_missions",
      response: jsonResponse(okBody),
      responseSummary: { id, currentTier: proof.currentTier, vestedCents: proof.vestedCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Bandit Micro-Boosts ----
  if (sub === "/boosts" && method === "GET") {
    const page = paginateCorpList(st.boosts, url);
    return {
      service: "corp_missions",
      response: jsonResponse({
        ok: true,
        boosts: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        dailyBoostSpentCents: st.dailyBoostSpentCents,
        boostDayKey: st.boostDayKey,
        totalBoostSpentCents: st.totalBoostSpentCents,
        dailyBoostCapCents: st.dailyBoostCapCents,
      }),
    };
  }

  if (sub === "/boosts" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_missions", req, path, body);
    if (idem.hit) return idem.hit;

    const ftcViolation = violatesFtcPart465(body);
    if (ftcViolation) {
      const errBody = { ok: false, code: "FTC_PART_465", error: ftcViolation };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    const campaignId = strField(body, "campaignId").trim();
    const effectiveCampaignKey = campaignId || "default_campaign";
    const armId = strField(body, "armId", "arm_default").trim();
    const amountCents = Math.round(numField(body, "amountCents", 0));
    if (amountCents <= 0) {
      const errBody = { ok: false, code: "INVALID_AMOUNT", error: "amountCents must be positive" };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
      };
    }

    // Enforce per-campaign cap even for unknown/unregistered campaignId!
    const campaign = campaignId ? st.campaigns.get(campaignId) : undefined;
    const campaignCap = campaign?.microBoostCapCents ?? DEFAULT_MICRO_BOOST_CAP_CENTS;
    const campaignSpent = campaign
      ? campaign.boostSpentCents
      : (st.unknownCampaignBoostSpentCents.get(effectiveCampaignKey) ?? 0);

    if (campaignSpent + amountCents > campaignCap) {
      const errBody = {
        ok: false,
        code: "BANDIT_BOOST_CAP_EXCEEDED",
        error: `Micro-boost ${amountCents}c exceeds campaign cap (${campaignSpent}c / ${campaignCap}c).`,
        campaignSpentCents: campaignSpent,
        campaignCapCents: campaignCap,
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "BANDIT_BOOST_CAP_EXCEEDED" },
      };
    }

    // Enforce Clock-day rolling global daily cap!
    if (st.dailyBoostSpentCents + amountCents > st.dailyBoostCapCents) {
      const errBody = {
        ok: false,
        code: "BANDIT_BOOST_CAP_EXCEEDED",
        error: `Micro-boost ${amountCents}c exceeds global daily cap (${st.dailyBoostSpentCents}c / ${st.dailyBoostCapCents}c).`,
        dailyBoostSpentCents: st.dailyBoostSpentCents,
        totalBoostSpentCents: st.totalBoostSpentCents,
        dailyBoostCapCents: st.dailyBoostCapCents,
      };
      idem.save(400, errBody);
      return {
        service: "corp_missions",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "BANDIT_BOOST_CAP_EXCEEDED" },
      };
    }

    let updatedCampaignSpent: number;
    if (campaign) {
      campaign.boostSpentCents += amountCents;
      updatedCampaignSpent = campaign.boostSpentCents;
    } else {
      updatedCampaignSpent = campaignSpent + amountCents;
      st.unknownCampaignBoostSpentCents.set(effectiveCampaignKey, updatedCampaignSpent);
    }
    st.dailyBoostSpentCents += amountCents;
    st.totalBoostSpentCents += amountCents;

    const boost: CorpMissionBoostRecord = {
      id: ctx.registry.nextId(ctx.state, "msn_bst"),
      campaignId: campaign?.id ?? effectiveCampaignKey,
      armId,
      amountCents,
      createdAtMs: nowMs,
    };
    st.boosts.push(boost);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_missions", "boost.recorded", {
      boostId: boost.id,
      campaignId: boost.campaignId,
      amountCents,
      dailyBoostSpentCents: st.dailyBoostSpentCents,
    });
    const okBody = {
      ok: true,
      boost,
      campaignSpentCents: updatedCampaignSpent,
      dailyBoostSpentCents: st.dailyBoostSpentCents,
      totalBoostSpentCents: st.totalBoostSpentCents,
    };
    idem.save(201, okBody);
    return {
      service: "corp_missions",
      response: jsonResponse(okBody, 201),
      responseSummary: { id: boost.id, amountCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "corp_missions",
    response: jsonResponse({ ok: false, error: `Unhandled corp_missions route ${method} ${path}` }, 404),
  };
}
