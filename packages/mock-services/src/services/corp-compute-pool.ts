/**
 * Corp Distributed Compute & Contributor Work-Batch Digital Twin
 * (WebGPU / BYOK Local / Cloud GPU Fiat / Verified Bounty Fiat).
 *
 * Routes under /mock/corp/compute-pool/*:
 * - POST /mock/corp/compute-pool/batches             Submit contributor work-batch (enforces TOS prohibition + non-PII/non-minor check)
 * - GET  /mock/corp/compute-pool/batches             List work-batches (supports limit/cursor pagination)
 * - GET  /mock/corp/compute-pool/batches/:id         Get work-batch detail
 * - POST /mock/corp/compute-pool/batches/:id/verify  Verify TOPLOC proof & credit payout ledger (never leaks expected hash; blocks retry after rejection)
 * - GET  /mock/corp/compute-pool/ledger              Inspect payout ledger & contributor totals (supports limit/cursor pagination)
 */

import { ADULT_AGE, MAX_AGE } from "@thenetwork/core";
import {
  beginCorpIdempotency,
  emitCorpWebhook,
  paginateCorpList,
} from "../corp-helpers.ts";
import {
  jsonResponse,
  numField,
  parseJsonBody,
  sha256Hex,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  CorpComputeBatchRecord,
  CorpComputePayoutEntry,
  CorpComputeTier,
  MockSessionState,
} from "../state.ts";

/** Canonical fiat-first Minimal-Crypto tiers only (legacy Web3 aliases rejected). */
const ALLOWED_TIERS = new Set<CorpComputeTier>([
  "webgpu",
  "byok_local",
  "cloud_gpu_fiat",
  "verified_bounty_fiat",
]);

const PROHIBITED_TOS_TIERS = new Set([
  "consumer_oauth_pool",
  "consumer_sub_share",
  "consumer_subscription_pool",
  "oauth_sub_share",
]);

const PII_TEXT_RE = /([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b\d{3}-\d{2}-\d{4}\b|(?:\+1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4})/i;

function publicBatch(batch: CorpComputeBatchRecord) {
  const { expectedToplocHash: _expectedToplocHash, ...rest } = batch;
  return rest;
}

export function summarizeCorpComputePoolState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.computePool;
  return {
    batches: [...st.batches.values()].map(publicBatch),
    payoutLedger: st.payoutLedger,
    totalPaidCents: st.totalPaidCents,
    rejectedAttempts: st.rejectedAttempts,
  };
}

export async function handleCorpComputePoolRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/compute-pool")) return null;

  const sub = path.slice("/mock/corp/compute-pool".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.computePool;

  if (sub === "/batches" && method === "GET") {
    const page = paginateCorpList([...st.batches.values()].map(publicBatch), url);
    return {
      service: "corp_compute_pool",
      response: jsonResponse({
        ok: true,
        batches: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/ledger" && method === "GET") {
    const byContributor: Record<string, number> = {};
    for (const entry of st.payoutLedger) {
      byContributor[entry.contributorId] = (byContributor[entry.contributorId] ?? 0) + entry.amountCents;
    }
    const page = paginateCorpList(st.payoutLedger, url);
    return {
      service: "corp_compute_pool",
      response: jsonResponse({
        ok: true,
        entries: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        totalPaidCents: st.totalPaidCents,
        byContributor,
      }),
      responseSummary: { entries: page.items.length, totalPaidCents: st.totalPaidCents },
    };
  }

  if (sub === "/batches" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_compute_pool", req, path, body);
    if (idem.hit) return idem.hit;

    const rawTier = (
      strField(body, "tier") ||
      strField(body, "source") ||
      strField(body, "providerType") ||
      ""
    ).trim().toLowerCase();
    const authMode = strField(body, "authMode").trim().toLowerCase();

    // 1. Hard TOS prohibition on consumer OAuth / consumer subscription sharing.
    if (
      PROHIBITED_TOS_TIERS.has(rawTier) ||
      PROHIBITED_TOS_TIERS.has(authMode) ||
      body.consumerOAuth === true ||
      body.sharedConsumerSubscription === true
    ) {
      const reason = `Tier '${rawTier || authMode || "consumer_sub_share"}' violates provider Terms of Service (consumer OAuth/subscription pooling prohibited).`;
      st.rejectedAttempts.push({ code: "TOS_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "TOS_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "TOS_PROHIBITED", tier: rawTier },
      };
    }

    if (!ALLOWED_TIERS.has(rawTier as CorpComputeTier)) {
      const errBody = {
        ok: false,
        code: "UNSUPPORTED_COMPUTE_TIER",
        error: `Unsupported compute tier '${rawTier}'. Allowed: webgpu, byok_local, cloud_gpu_fiat, verified_bounty_fiat`,
      };
      idem.save(400, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 400),
      };
    }

    // 2. Non-PII / non-minor workload check (and adult contributor check).
    // An omitted age defaults to adult; a present age must be a finite number
    // at or above ADULT_AGE. A string or object age ("12") used to fall back
    // to ADULT_AGE and wave a minor contributor through.
    // spec/corpComputePool.md: contributor aged 18 through 120. Parse the
    // age once so a string age ("121") hits the same maximum as a numeric
    // one instead of falling into the minor-workload rejection below.
    const parsedContributorAge =
      typeof body.contributorAge === "string" && body.contributorAge.trim() !== ""
        ? Number(body.contributorAge)
        : body.contributorAge;
    if (
      typeof parsedContributorAge === "number" &&
      Number.isFinite(parsedContributorAge) &&
      parsedContributorAge > MAX_AGE
    ) {
      const reason = `Distributed compute pool requires a contributor age of ${MAX_AGE} or less.`;
      st.rejectedAttempts.push({ code: "INVALID_CONTRIBUTOR_AGE", reason, atMs: nowMs });
      const errBody = { ok: false, code: "INVALID_CONTRIBUTOR_AGE", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "INVALID_CONTRIBUTOR_AGE" },
      };
    }
    const ageUnproven =
      body.contributorAge !== undefined &&
      (typeof body.contributorAge !== "number" ||
        !Number.isFinite(body.contributorAge) ||
        body.contributorAge < ADULT_AGE);
    if (
      body.containsMinorData === true ||
      body.minorCohort === true ||
      ageUnproven
    ) {
      const reason = "Distributed compute pool strictly prohibits minor data workloads and minor contributors.";
      st.rejectedAttempts.push({ code: "MINOR_WORKLOAD_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_WORKLOAD_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "MINOR_WORKLOAD_PROHIBITED" },
      };
    }

    const workloadPreview = strField(body, "workloadPreview") || strField(body, "sampleInput");
    if (body.containsPii === true || (workloadPreview && PII_TEXT_RE.test(workloadPreview))) {
      const reason = "Distributed compute pool rejects workloads containing member PII.";
      st.rejectedAttempts.push({ code: "WORKLOAD_PII_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "WORKLOAD_PII_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "WORKLOAD_PII_PROHIBITED" },
      };
    }

    const id = ctx.registry.nextId(ctx.state, "cmp_bat");
    const contributorId = strField(body, "contributorId", "contrib_anon");
    const modelName = strField(body, "modelName", "qwen3-32b-open");
    const workloadKind = strField(body, "workloadKind", "synthetic_embedding");
    const tokensProcessed = Math.max(1, Math.round(numField(body, "tokensProcessed", 10_000)));
    const rewardCents = Math.max(1, Math.round(numField(body, "rewardCents", Math.ceil(tokensProcessed / 500))));
    const expectedToplocHash =
      strField(body, "expectedToplocHash").trim() ||
      sha256Hex(`${id}:${contributorId}:${modelName}:${tokensProcessed}`).slice(0, 32);

    const batch: CorpComputeBatchRecord = {
      id,
      contributorId,
      tier: rawTier as CorpComputeTier,
      modelName,
      workloadKind,
      tokensProcessed,
      expectedToplocHash,
      rewardCents,
      status: "queued",
      toplocVerified: false,
      createdAtMs: nowMs,
    };
    st.batches.set(id, batch);

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_compute_pool", "batch.created", {
      batchId: id,
      contributorId,
      tier: batch.tier,
      rewardCents,
    });
    const okBody = { ok: true, batch: publicBatch(batch) };
    idem.save(201, okBody);
    return {
      service: "corp_compute_pool",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, tier: batch.tier, rewardCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const batchGet = /^\/batches\/([^/]+)$/.exec(sub);
  if (batchGet && method === "GET") {
    const id = decodeURIComponent(batchGet[1]!);
    const batch = st.batches.get(id);
    if (!batch) {
      return {
        service: "corp_compute_pool",
        response: jsonResponse({ ok: false, code: "BATCH_NOT_FOUND", error: `Unknown batch ${id}` }, 404),
      };
    }
    return {
      service: "corp_compute_pool",
      response: jsonResponse({ ok: true, batch: publicBatch(batch) }),
    };
  }

  const verifyMatch = /^\/batches\/([^/]+)\/verify$/.exec(sub);
  if (verifyMatch && method === "POST") {
    const id = decodeURIComponent(verifyMatch[1]!);
    const batch = st.batches.get(id);
    if (!batch) {
      return {
        service: "corp_compute_pool",
        response: jsonResponse({ ok: false, code: "BATCH_NOT_FOUND", error: `Unknown batch ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_compute_pool", req, path, body);
    if (idem.hit) return idem.hit;

    if (batch.toplocVerified) {
      const errBody = { ok: false, code: "ALREADY_VERIFIED", error: `Batch ${id} already verified and paid` };
      idem.save(409, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 409),
      };
    }

    // Block verification retries once a batch has been rejected on TOPLOC mismatch.
    if (batch.status === "rejected") {
      const reason = `Batch ${id} was rejected after TOPLOC verification failure and cannot be retried.`;
      st.rejectedAttempts.push({ code: "BATCH_REJECTED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "BATCH_REJECTED", error: reason };
      idem.save(409, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 409),
        responseSummary: { id, code: "BATCH_REJECTED" },
      };
    }

    const submittedHash = (strField(body, "toplocHash") || strField(body, "topKHash") || strField(body, "proofHash")).trim();
    if (!submittedHash || submittedHash !== batch.expectedToplocHash) {
      batch.status = "rejected";
      const reason = "TOPLOC activation digest mismatch; payout withheld.";
      st.rejectedAttempts.push({ code: "TOPLOC_VERIFICATION_FAILED", reason, atMs: nowMs });
      const webhookTriggered = await emitCorpWebhook(ctx, "corp_compute_pool", "batch.rejected", {
        batchId: id,
        contributorId: batch.contributorId,
      });
      // SECURITY: NEVER leak expectedToplocHash in the 422 response body!
      const errBody = {
        ok: false,
        code: "TOPLOC_VERIFICATION_FAILED",
        error: reason,
      };
      idem.save(422, errBody);
      return {
        service: "corp_compute_pool",
        response: jsonResponse(errBody, 422),
        responseSummary: { id, code: "TOPLOC_VERIFICATION_FAILED" },
        ...(webhookTriggered.length ? { webhookTriggered } : {}),
      };
    }

    batch.status = "verified";
    batch.toplocVerified = true;
    batch.verifiedAtMs = nowMs;
    const payout: CorpComputePayoutEntry = {
      id: ctx.registry.nextId(ctx.state, "cmp_pay"),
      batchId: batch.id,
      contributorId: batch.contributorId,
      tier: batch.tier,
      amountCents: batch.rewardCents,
      verifiedAtMs: nowMs,
    };
    st.payoutLedger.push(payout);
    st.totalPaidCents += payout.amountCents;

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_compute_pool", "batch.verified", {
      batchId: batch.id,
      payoutId: payout.id,
      contributorId: payout.contributorId,
      amountCents: payout.amountCents,
    });
    const okBody = {
      ok: true,
      batch: publicBatch(batch),
      payout,
      totalPaidCents: st.totalPaidCents,
    };
    idem.save(200, okBody);
    return {
      service: "corp_compute_pool",
      response: jsonResponse(okBody),
      responseSummary: { id, payoutId: payout.id, amountCents: payout.amountCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "corp_compute_pool",
    response: jsonResponse({ ok: false, error: `Unhandled corp_compute_pool route ${method} ${path}` }, 404),
  };
}
