/**
 * Corp Demand Exchange Digital Twin (Two-Stage Bid-Blind Admission, 10% Holdout, Calibration & Auto-Quarantine).
 *
 * Routes under /mock/corp/demand-exchange/*:
 * - POST /mock/corp/demand-exchange/admissions        Stage 1 bid-blind organic utility admission (requires E[U] >= 78; rejects bid leakage)
 * - GET  /mock/corp/demand-exchange/admissions        List admissions (paginated)
 * - POST /mock/corp/demand-exchange/fills             Stage 2 adult-only commercial fill with deterministic 10% holdout & quarantine check
 * - GET  /mock/corp/demand-exchange/fills             List fills (paginated)
 * - POST /mock/corp/demand-exchange/outcomes          Record actual post-fill utility, satisfaction & dispute; triggers auto-quarantine (<75% satisfaction or >8% dispute rate)
 * - GET  /mock/corp/demand-exchange/calibration       Inspect simulated-vs-actual calibration error & quarantined sponsors
 * - GET  /mock/corp/demand-exchange/sponsors/:id      Inspect sponsor health & quarantine status
 */

import { ADULT_AGE, MAX_AGE, hash32 } from "@thenetwork/core";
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
  CorpDemandAdmissionRecord,
  CorpDemandFillRecord,
  CorpDemandOutcomeRecord,
  CorpDemandSponsorHealth,
  MockSessionState,
} from "../state.ts";

const MIN_ORGANIC_UTILITY_SCORE = 78;
const MAX_ORGANIC_UTILITY_SCORE = 100;
const HOLDOUT_PERCENT = 10;
const MIN_SATISFACTION_RATE = 0.75;
const MAX_DISPUTE_RATE = 0.08;

export function summarizeCorpDemandExchangeState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.demandExchange;
  return {
    admissions: [...st.admissions.values()],
    fills: [...st.fills.values()],
    outcomes: st.outcomes,
    sponsors: [...st.sponsorHealth.values()],
    rejectedAttempts: st.rejectedAttempts,
  };
}

export async function handleCorpDemandExchangeRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/demand-exchange")) return null;

  const sub = path.slice("/mock/corp/demand-exchange".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.demandExchange;

  // ---- Stage 1: Bid-Blind Organic Utility Admission (E[U] >= 78) ----
  if (sub === "/admissions" && method === "GET") {
    const page = paginateCorpList([...st.admissions.values()], url);
    return {
      service: "corp_demand_exchange",
      response: jsonResponse({
        ok: true,
        admissions: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
    };
  }

  if (sub === "/admissions" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_demand_exchange", req, path, body);
    if (idem.hit) return idem.hit;

    // Stage 1 must be strictly bid-blind.
    if (
      body.bidCents !== undefined ||
      body.bidAmountCents !== undefined ||
      body.sponsorBid !== undefined ||
      body.stage1BidInjected === true
    ) {
      const reason = "Stage 1 organic admission is strictly bid-blind; commercial bid parameters are prohibited.";
      st.rejectedAttempts.push({ code: "STAGE1_BID_BLIND_VIOLATION", reason, atMs: nowMs });
      const errBody = { ok: false, code: "STAGE1_BID_BLIND_VIOLATION", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "STAGE1_BID_BLIND_VIOLATION" },
      };
    }

    const memberAge = numField(body, "memberAge", ADULT_AGE);
    if (body.isMinor === true || memberAge < ADULT_AGE) {
      const reason = "Stage 1 demand-exchange admission is adult-only; members under 18 are never admitted.";
      st.rejectedAttempts.push({ code: "MINOR_ADMISSION_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_ADMISSION_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "MINOR_ADMISSION_PROHIBITED" },
      };
    }

    if (memberAge > MAX_AGE) {
      const reason = `Stage 1 demand-exchange admission requires a member age of ${MAX_AGE} or less.`;
      st.rejectedAttempts.push({ code: "INVALID_MEMBER_AGE", reason, atMs: nowMs });
      const errBody = { ok: false, code: "INVALID_MEMBER_AGE", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "INVALID_MEMBER_AGE" },
      };
    }

    const expectedUtility = numField(body, "expectedUtility", numField(body, "utilityScore", -1));
    if (expectedUtility < MIN_ORGANIC_UTILITY_SCORE) {
      const reason = `Expected organic utility E[U]=${expectedUtility} is below the minimum admission floor of ${MIN_ORGANIC_UTILITY_SCORE}.`;
      st.rejectedAttempts.push({ code: "UTILITY_BELOW_FLOOR", reason, atMs: nowMs });
      const errBody = {
        ok: false,
        code: "UTILITY_BELOW_FLOOR",
        minUtility: MIN_ORGANIC_UTILITY_SCORE,
        expectedUtility,
        error: reason,
      };
      idem.save(422, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 422),
        responseSummary: { code: "UTILITY_BELOW_FLOOR", expectedUtility },
      };
    }

    if (expectedUtility > MAX_ORGANIC_UTILITY_SCORE) {
      const reason = `Expected organic utility E[U]=${expectedUtility} is above the maximum admission ceiling of ${MAX_ORGANIC_UTILITY_SCORE}.`;
      st.rejectedAttempts.push({ code: "UTILITY_ABOVE_CEILING", reason, atMs: nowMs });
      const errBody = {
        ok: false,
        code: "UTILITY_ABOVE_CEILING",
        maxUtility: MAX_ORGANIC_UTILITY_SCORE,
        expectedUtility,
        error: reason,
      };
      idem.save(422, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 422),
        responseSummary: { code: "UTILITY_ABOVE_CEILING", expectedUtility },
      };
    }

    const id = ctx.registry.nextId(ctx.state, "dmx_adm");
    const admission: CorpDemandAdmissionRecord = {
      id,
      slotKey: strField(body, "slotKey", `slot_${id}`),
      category: strField(body, "category", "local_venue"),
      expectedUtility,
      bidBlindVerified: true,
      status: "admitted",
      createdAtMs: nowMs,
    };
    st.admissions.set(id, admission);

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_demand_exchange", "demand.admitted", {
      admissionId: id,
      expectedUtility,
    });
    const okBody = { ok: true, admission };
    idem.save(201, okBody);
    return {
      service: "corp_demand_exchange",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, expectedUtility },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Stage 2: Adult-Only Commercial Fill & 10% Holdout ----
  if (sub === "/fills" && method === "GET") {
    const page = paginateCorpList([...st.fills.values()], url);
    return {
      service: "corp_demand_exchange",
      response: jsonResponse({
        ok: true,
        fills: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
    };
  }

  if (sub === "/fills" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_demand_exchange", req, path, body);
    if (idem.hit) return idem.hit;

    const admissionId = strField(body, "admissionId").trim();
    const admission = st.admissions.get(admissionId);
    if (!admission) {
      const errBody = {
        ok: false,
        code: "ADMISSION_REQUIRED",
        error: `Stage 1 bid-blind admission '${admissionId}' not found.`,
      };
      idem.save(404, errBody);
      return { service: "corp_demand_exchange", response: jsonResponse(errBody, 404) };
    }

    // Strict adult-only commercial fill check.
    const memberAge = numField(body, "memberAge", ADULT_AGE);
    if (body.isMinor === true || memberAge < ADULT_AGE) {
      const reason = "Stage 2 commercial fills are strictly adult-only; minors are never served commercial demand.";
      st.rejectedAttempts.push({ code: "MINOR_COMMERCIAL_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_COMMERCIAL_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "MINOR_COMMERCIAL_PROHIBITED" },
      };
    }

    if (memberAge > MAX_AGE) {
      const reason = `Stage 2 commercial fills require a member age of ${MAX_AGE} or less.`;
      st.rejectedAttempts.push({ code: "INVALID_MEMBER_AGE", reason, atMs: nowMs });
      const errBody = { ok: false, code: "INVALID_MEMBER_AGE", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "INVALID_MEMBER_AGE" },
      };
    }

    const sponsorId = strField(body, "sponsorId", "sponsor_default").trim();
    const health = st.sponsorHealth.get(sponsorId);
    if (health?.quarantined) {
      const reason = `Sponsor '${sponsorId}' is auto-quarantined (${health.quarantineReason ?? "quality threshold breached"}).`;
      st.rejectedAttempts.push({ code: "SPONSOR_QUARANTINED", reason, atMs: nowMs });
      const errBody = {
        ok: false,
        code: "SPONSOR_QUARANTINED",
        sponsorId,
        quarantineReason: health.quarantineReason,
        error: reason,
      };
      idem.save(403, errBody);
      return {
        service: "corp_demand_exchange",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "SPONSOR_QUARANTINED", sponsorId },
      };
    }

    const memberId = strField(body, "memberId", "adult_member").trim();
    const bidCents = Math.max(0, Math.round(numField(body, "bidCents", 150)));

    // Deterministic 10% holdout bucket (0..99; < 10 is holdout_organic).
    const explicitBucket = typeof body.holdoutBucket === "number" ? Math.floor(body.holdoutBucket) : undefined;
    const holdoutBucket =
      explicitBucket !== undefined
        ? ((explicitBucket % 100) + 100) % 100
        : hash32("corp-demand-holdout", ctx.state.seed, admissionId, memberId) % 100;
    const inHoldout = body.forceHoldout === true || (body.forceHoldout !== false && holdoutBucket < HOLDOUT_PERCENT);

    const id = ctx.registry.nextId(ctx.state, "dmx_fil");
    const fill: CorpDemandFillRecord = {
      id,
      admissionId,
      sponsorId,
      memberId,
      outcome: inHoldout ? "holdout_organic" : "commercial_filled",
      holdoutBucket,
      simulatedUtility: admission.expectedUtility,
      bidCents,
      commercialBilledCents: inHoldout ? 0 : bidCents,
      createdAtMs: nowMs,
    };
    st.fills.set(id, fill);

    const eventType = inHoldout ? "demand.holdout" : "demand.filled";
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_demand_exchange", eventType, {
      fillId: id,
      sponsorId,
      outcome: fill.outcome,
      commercialBilledCents: fill.commercialBilledCents,
    });
    const okBody = { ok: true, fill };
    idem.save(201, okBody);
    return {
      service: "corp_demand_exchange",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, outcome: fill.outcome, holdoutBucket },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Calibration Tracking & Auto-Quarantine (<75% satisfaction or >8% disputes) ----
  if (sub === "/outcomes" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_demand_exchange", req, path, body);
    if (idem.hit) return idem.hit;

    const fillId = strField(body, "fillId").trim();
    const fill = st.fills.get(fillId);
    if (!fill) {
      const errBody = { ok: false, code: "FILL_NOT_FOUND", error: `Unknown fill '${fillId}'` };
      idem.save(404, errBody);
      return { service: "corp_demand_exchange", response: jsonResponse(errBody, 404) };
    }

    const actualUtility = numField(body, "actualUtility", fill.simulatedUtility);
    const rawSatisfaction = numField(body, "satisfactionRate", numField(body, "satisfaction", 0.9));
    // Normalize percentage inputs (0..100) to 0..1.
    const satisfactionRate = Math.max(0, Math.min(1, rawSatisfaction > 1 ? rawSatisfaction / 100 : rawSatisfaction));
    const disputed = body.disputed === true;

    const outcome: CorpDemandOutcomeRecord = {
      id: ctx.registry.nextId(ctx.state, "dmx_out"),
      fillId,
      sponsorId: fill.sponsorId,
      simulatedUtility: fill.simulatedUtility,
      actualUtility,
      satisfactionRate,
      disputed,
      recordedAtMs: nowMs,
    };
    st.outcomes.push(outcome);

    let health = st.sponsorHealth.get(fill.sponsorId);
    if (!health) {
      health = {
        sponsorId: fill.sponsorId,
        totalOutcomes: 0,
        satisfactionSum: 0,
        disputeCount: 0,
        rollingSatisfactionRate: 1,
        rollingDisputeRate: 0,
        quarantined: false,
      };
      st.sponsorHealth.set(fill.sponsorId, health);
    }

    health.totalOutcomes += 1;
    health.satisfactionSum += satisfactionRate;
    if (disputed) health.disputeCount += 1;
    health.rollingSatisfactionRate = Number((health.satisfactionSum / health.totalOutcomes).toFixed(4));
    health.rollingDisputeRate = Number((health.disputeCount / health.totalOutcomes).toFixed(4));

    const newlyQuarantinedReasons: string[] = [];
    if (health.rollingSatisfactionRate < MIN_SATISFACTION_RATE) {
      newlyQuarantinedReasons.push(
        `satisfaction ${(health.rollingSatisfactionRate * 100).toFixed(1)}% < ${(MIN_SATISFACTION_RATE * 100).toFixed(0)}%`,
      );
    }
    if (health.rollingDisputeRate > MAX_DISPUTE_RATE) {
      newlyQuarantinedReasons.push(
        `dispute rate ${(health.rollingDisputeRate * 100).toFixed(1)}% > ${(MAX_DISPUTE_RATE * 100).toFixed(0)}%`,
      );
    }

    let webhookTriggered: string[] = [];
    if (newlyQuarantinedReasons.length > 0 && !health.quarantined) {
      health.quarantined = true;
      health.quarantineReason = newlyQuarantinedReasons.join("; ");
      health.quarantinedAtMs = nowMs;
      webhookTriggered = await emitCorpWebhook(ctx, "corp_demand_exchange", "demand.sponsor.quarantined", {
        sponsorId: fill.sponsorId,
        reason: health.quarantineReason,
        rollingSatisfactionRate: health.rollingSatisfactionRate,
        rollingDisputeRate: health.rollingDisputeRate,
      });
    }

    const okBody = { ok: true, outcome, sponsorHealth: health };
    idem.save(201, okBody);
    return {
      service: "corp_demand_exchange",
      response: jsonResponse(okBody, 201),
      responseSummary: { id: outcome.id, quarantined: health.quarantined },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  if (sub === "/calibration" && method === "GET") {
    const count = st.outcomes.length;
    const simulatedMean =
      count > 0 ? Number((st.outcomes.reduce((a, o) => a + o.simulatedUtility, 0) / count).toFixed(2)) : 0;
    const actualMean =
      count > 0 ? Number((st.outcomes.reduce((a, o) => a + o.actualUtility, 0) / count).toFixed(2)) : 0;
    const meanAbsCalibrationError =
      count > 0
        ? Number((st.outcomes.reduce((a, o) => a + Math.abs(o.simulatedUtility - o.actualUtility), 0) / count).toFixed(2))
        : 0;
    const totalFills = st.fills.size;
    const holdoutFills = [...st.fills.values()].filter((f) => f.outcome === "holdout_organic").length;
    const quarantinedSponsors = [...st.sponsorHealth.values()].filter((s) => s.quarantined);
    return {
      service: "corp_demand_exchange",
      response: jsonResponse({
        ok: true,
        sampleCount: count,
        simulatedMean,
        actualMean,
        meanAbsCalibrationError,
        totalFills,
        holdoutFills,
        holdoutRate: totalFills > 0 ? Number((holdoutFills / totalFills).toFixed(4)) : 0,
        quarantinedSponsors,
      }),
    };
  }

  const sponsorGet = /^\/sponsors\/([^/]+)$/.exec(sub);
  if (sponsorGet && method === "GET") {
    const sponsorId = decodeURIComponent(sponsorGet[1]!);
    const health = st.sponsorHealth.get(sponsorId);
    if (!health) {
      return {
        service: "corp_demand_exchange",
        response: jsonResponse({ ok: false, code: "SPONSOR_NOT_FOUND", error: `Unknown sponsor '${sponsorId}'` }, 404),
      };
    }
    return {
      service: "corp_demand_exchange",
      response: jsonResponse({ ok: true, sponsorHealth: health }),
    };
  }

  return {
    service: "corp_demand_exchange",
    response: jsonResponse({ ok: false, error: `Unhandled corp_demand_exchange route ${method} ${path}` }, 404),
  };
}
