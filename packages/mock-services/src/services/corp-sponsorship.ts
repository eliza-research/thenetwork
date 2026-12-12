/**
 * Corp Sponsor CRM & Event Escrow Digital Twin.
 *
 * Routes under /mock/corp/sponsorship/*:
 * - POST /mock/corp/sponsorship/cohorts                   Validate & register k-anonymous cohort card (k >= 25, zero PII, adult-only)
 * - GET  /mock/corp/sponsorship/cohorts                   List validated cohorts (supports limit/cursor pagination)
 * - GET  /mock/corp/sponsorship/cohorts/:id               Get cohort detail
 * - POST /mock/corp/sponsorship/proposals                 Create sponsor proposal linked to validated cohort
 * - GET  /mock/corp/sponsorship/proposals                 List proposals (supports limit/cursor pagination)
 * - GET  /mock/corp/sponsorship/proposals/:id             Get proposal detail
 * - POST /mock/corp/sponsorship/proposals/:id/messages    Record sponsor/agent counter-offer, message, accept, or reject (blocks mutations once fulfilled/released/funded)
 * - POST /mock/corp/sponsorship/proposals/:id/escrow      Deposit escrow funds for accepted proposal
 * - POST /mock/corp/sponsorship/proposals/:id/proof       Submit proof of event fulfillment
 * - POST /mock/corp/sponsorship/proposals/:id/release     Release escrow payout settled using final negotiatedAmountCents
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
  CorpSponsorshipCohortRecord,
  CorpSponsorshipMessageRecord,
  CorpSponsorshipProposalRecord,
  MockSessionState,
} from "../state.ts";

const MIN_K_ANONYMITY = 25;

const FORBIDDEN_PII_KEYS = new Set([
  "email",
  "emails",
  "phone",
  "phones",
  "phonenumber",
  "ssn",
  "fullname",
  "firstname",
  "lastname",
  "memberids",
  "userids",
  "handles",
  "address",
  "streetaddress",
  "dob",
  "birthdate",
  "dateofbirth",
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RE = /(?:\+1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]?\d{3}[-.\s]?\d{4}/;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;

function detectPiiInPayload(value: unknown, path = ""): string | null {
  if (typeof value === "string") {
    if (EMAIL_RE.test(value)) return `email detected in ${path || "payload"}`;
    if (PHONE_RE.test(value)) return `phone number detected in ${path || "payload"}`;
    if (SSN_RE.test(value)) return `SSN pattern detected in ${path || "payload"}`;
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = detectPiiInPayload(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normKey = k.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (FORBIDDEN_PII_KEYS.has(normKey)) {
        return `prohibited PII field '${k}'`;
      }
      const hit = detectPiiInPayload(v, path ? `${path}.${k}` : k);
      if (hit) return hit;
    }
  }
  return null;
}

export function summarizeCorpSponsorshipState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.sponsorship;
  return {
    cohorts: [...st.cohorts.values()],
    proposals: [...st.proposals.values()],
    totalEscrowDepositedCents: st.totalEscrowDepositedCents,
    totalEscrowReleasedCents: st.totalEscrowReleasedCents,
  };
}

export async function handleCorpSponsorshipRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/sponsorship")) return null;

  const sub = path.slice("/mock/corp/sponsorship".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.sponsorship;

  // ---- Cohorts ----
  if (sub === "/cohorts" && method === "GET") {
    const page = paginateCorpList([...st.cohorts.values()], url);
    return {
      service: "corp_sponsorship",
      response: jsonResponse({
        ok: true,
        cohorts: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/cohorts" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_sponsorship", req, path, body);
    if (idem.hit) return idem.hit;

    const k = Math.floor(numField(body, "k", numField(body, "cohortSize", 0)));
    if (body.includesMinors === true || (typeof body.minAge === "number" && body.minAge < ADULT_AGE)) {
      const errBody = {
        ok: false,
        code: "MINOR_SPONSORSHIP_PROHIBITED",
        error: "Commercial sponsorship cohort cards must exclude minors.",
      };
      idem.save(403, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "MINOR_SPONSORSHIP_PROHIBITED" },
      };
    }

    const piiHit = detectPiiInPayload(body);
    if (piiHit) {
      const errBody = {
        ok: false,
        code: "PII_PROHIBITED",
        error: `Cohort card rejected due to PII: ${piiHit}`,
      };
      idem.save(400, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "PII_PROHIBITED" },
      };
    }

    if (k < MIN_K_ANONYMITY) {
      const errBody = {
        ok: false,
        code: "K_ANONYMITY_VIOLATION",
        error: `Cohort size k=${k} is below the minimum k-anonymity floor of ${MIN_K_ANONYMITY}.`,
        minK: MIN_K_ANONYMITY,
      };
      idem.save(400, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "K_ANONYMITY_VIOLATION", k },
      };
    }

    const id = ctx.registry.nextId(ctx.state, "sp_coh");
    const tags = Array.isArray(body.tags) ? body.tags.map(String) : [];
    const cohort: CorpSponsorshipCohortRecord = {
      id,
      k,
      city: strField(body, "city", "nyc"),
      category: strField(body, "category", "builders"),
      summary: strField(body, "summary", `k=${k} anonymous adult cohort`),
      tags,
      validatedAtMs: nowMs,
    };
    st.cohorts.set(id, cohort);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_sponsorship", "cohort.validated", {
      cohortId: id,
      k,
      city: cohort.city,
    });
    const okBody = { ok: true, cohort };
    idem.save(201, okBody);
    return {
      service: "corp_sponsorship",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, k },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const cohortGet = /^\/cohorts\/([^/]+)$/.exec(sub);
  if (cohortGet && method === "GET") {
    const id = decodeURIComponent(cohortGet[1]!);
    const cohort = st.cohorts.get(id);
    if (!cohort) {
      return {
        service: "corp_sponsorship",
        response: jsonResponse({ ok: false, code: "COHORT_NOT_FOUND", error: `Unknown cohort ${id}` }, 404),
      };
    }
    return {
      service: "corp_sponsorship",
      response: jsonResponse({ ok: true, cohort }),
    };
  }

  // ---- Proposals ----
  if (sub === "/proposals" && method === "GET") {
    const page = paginateCorpList([...st.proposals.values()], url);
    return {
      service: "corp_sponsorship",
      response: jsonResponse({
        ok: true,
        proposals: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        totalEscrowDepositedCents: st.totalEscrowDepositedCents,
        totalEscrowReleasedCents: st.totalEscrowReleasedCents,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/proposals" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_sponsorship", req, path, body);
    if (idem.hit) return idem.hit;

    const cohortId = strField(body, "cohortId").trim();
    const cohort = st.cohorts.get(cohortId);
    if (!cohort) {
      const errBody = {
        ok: false,
        code: "VALIDATED_COHORT_REQUIRED",
        error: `Cohort '${cohortId}' not found; validate a k>=${MIN_K_ANONYMITY} cohort first.`,
      };
      idem.save(400, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 400),
      };
    }
    const amountCents = Math.round(numField(body, "amountCents", 0));
    if (amountCents <= 0) {
      const errBody = { ok: false, code: "INVALID_AMOUNT", error: "amountCents must be positive" };
      idem.save(400, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 400),
      };
    }
    const id = ctx.registry.nextId(ctx.state, "sp_prop");
    const firstMsg: CorpSponsorshipMessageRecord = {
      id: ctx.registry.nextId(ctx.state, "sp_msg"),
      from: "agent",
      kind: "proposal",
      amountCents,
      text: strField(body, "pitchText", `Sponsorship proposal for ${strField(body, "eventName", "Salon")}`),
      atMs: nowMs,
    };
    const proposal: CorpSponsorshipProposalRecord = {
      id,
      cohortId,
      sponsorName: strField(body, "sponsorName", "Sponsor Co"),
      eventName: strField(body, "eventName", "Community Salon"),
      deliverables: Array.isArray(body.deliverables) ? body.deliverables.map(String) : ["venue_host", "logo_credit"],
      initialAmountCents: amountCents,
      currentAmountCents: amountCents,
      negotiatedAmountCents: amountCents,
      status: "proposed",
      escrowStatus: "unfunded",
      escrowDepositedCents: 0,
      proofVerified: false,
      payoutReleasedCents: 0,
      messages: [firstMsg],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.proposals.set(id, proposal);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_sponsorship", "proposal.created", {
      proposalId: id,
      cohortId,
      amountCents,
    });
    const okBody = { ok: true, proposal };
    idem.save(201, okBody);
    return {
      service: "corp_sponsorship",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, amountCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const propGet = /^\/proposals\/([^/]+)$/.exec(sub);
  if (propGet && method === "GET") {
    const id = decodeURIComponent(propGet[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_sponsorship",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    return {
      service: "corp_sponsorship",
      response: jsonResponse({ ok: true, proposal }),
    };
  }

  const msgMatch = /^\/proposals\/([^/]+)\/messages$/.exec(sub);
  if (msgMatch && method === "POST") {
    const id = decodeURIComponent(msgMatch[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_sponsorship",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_sponsorship", req, path, body);
    if (idem.hit) return idem.hit;

    // Reject all mutations once fulfilled, paid, rejected, or escrow released.
    if (
      proposal.status === "fulfilled" ||
      proposal.status === "paid" ||
      proposal.status === "rejected" ||
      proposal.escrowStatus === "released"
    ) {
      const errBody = {
        ok: false,
        code: "PROPOSAL_CLOSED",
        error: `Proposal is locked (${proposal.status}, escrow=${proposal.escrowStatus}) and cannot be mutated.`,
      };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }

    const from = strField(body, "from", "sponsor") === "agent" ? "agent" : "sponsor";
    const rawKind = strField(body, "kind", "message");
    const kind: CorpSponsorshipMessageRecord["kind"] =
      rawKind === "counter_offer" || rawKind === "accept" || rawKind === "reject" || rawKind === "proposal"
        ? rawKind
        : "message";

    // Reject price/status mutations once escrow is funded.
    if (proposal.escrowStatus === "funded" && kind !== "message") {
      const errBody = {
        ok: false,
        code: "ESCROW_LOCKED",
        error: "Cannot alter negotiated terms or proposal status after escrow has been funded.",
      };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }

    const counterAmount = numField(body, "amountCents", 0);
    if (
      proposal.status === "accepted" &&
      (kind === "counter_offer" ||
        (kind === "accept" && counterAmount > 0 && Math.round(counterAmount) !== proposal.negotiatedAmountCents))
    ) {
      const errBody = {
        ok: false,
        code: "COUNTER_OFFER_BLOCKED_AFTER_ACTIVATION",
        error: "Counter-offers are only permitted while the proposal is still being negotiated.",
      };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }
    if (kind === "counter_offer") {
      if (counterAmount <= 0) {
        const errBody = { ok: false, code: "INVALID_AMOUNT", error: "counter_offer requires positive amountCents" };
        idem.save(400, errBody);
        return {
          service: "corp_sponsorship",
          response: jsonResponse(errBody, 400),
        };
      }
      const rounded = Math.round(counterAmount);
      proposal.currentAmountCents = rounded;
      proposal.negotiatedAmountCents = rounded;
      proposal.status = "countered";
    } else if (kind === "accept") {
      if (counterAmount > 0) {
        const rounded = Math.round(counterAmount);
        proposal.currentAmountCents = rounded;
        proposal.negotiatedAmountCents = rounded;
      } else {
        proposal.negotiatedAmountCents = proposal.currentAmountCents;
      }
      proposal.status = "accepted";
    } else if (kind === "reject") {
      proposal.status = "rejected";
    }
    const msg: CorpSponsorshipMessageRecord = {
      id: ctx.registry.nextId(ctx.state, "sp_msg"),
      from,
      kind,
      ...(counterAmount > 0 ? { amountCents: Math.round(counterAmount) } : {}),
      text: strField(body, "text", kind),
      atMs: nowMs,
    };
    proposal.messages.push(msg);
    proposal.updatedAtMs = nowMs;

    let webhookTriggered: string[] = [];
    if (kind === "accept" || kind === "reject") {
      webhookTriggered = await emitCorpWebhook(ctx, "corp_sponsorship", `proposal.${kind === "accept" ? "accepted" : "rejected"}`, {
        proposalId: id,
        negotiatedAmountCents: proposal.negotiatedAmountCents,
      });
    }
    const okBody = { ok: true, message: msg, proposal };
    idem.save(200, okBody);
    return {
      service: "corp_sponsorship",
      response: jsonResponse(okBody),
      responseSummary: { id, status: proposal.status, negotiatedAmountCents: proposal.negotiatedAmountCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const escrowMatch = /^\/proposals\/([^/]+)\/escrow$/.exec(sub);
  if (escrowMatch && method === "POST") {
    const id = decodeURIComponent(escrowMatch[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_sponsorship",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_sponsorship", req, path, body);
    if (idem.hit) return idem.hit;

    if (proposal.status !== "accepted") {
      const errBody = { ok: false, code: "PROPOSAL_NOT_ACCEPTED", error: "Proposal must be accepted before escrow deposit." };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }
    if (proposal.escrowStatus !== "unfunded") {
      const errBody = { ok: false, code: "ESCROW_ALREADY_FUNDED", error: "Escrow already funded" };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }
    const amountCents = Math.round(numField(body, "amountCents", proposal.negotiatedAmountCents));
    if (amountCents < proposal.negotiatedAmountCents) {
      const errBody = {
        ok: false,
        code: "INSUFFICIENT_ESCROW_DEPOSIT",
        error: `Deposit ${amountCents}c is below agreed amount ${proposal.negotiatedAmountCents}c`,
      };
      idem.save(400, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 400),
      };
    }
    proposal.escrowId = ctx.registry.nextId(ctx.state, "sp_esc");
    proposal.escrowStatus = "funded";
    proposal.escrowDepositedCents = amountCents;
    proposal.updatedAtMs = nowMs;
    st.totalEscrowDepositedCents += amountCents;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_sponsorship", "escrow.funded", {
      proposalId: id,
      escrowId: proposal.escrowId,
      depositedCents: amountCents,
      negotiatedAmountCents: proposal.negotiatedAmountCents,
    });
    const okBody = { ok: true, proposal };
    idem.save(201, okBody);
    return {
      service: "corp_sponsorship",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, escrowId: proposal.escrowId, amountCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const proofMatch = /^\/proposals\/([^/]+)\/proof$/.exec(sub);
  if (proofMatch && method === "POST") {
    const id = decodeURIComponent(proofMatch[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_sponsorship",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_sponsorship", req, path, body);
    if (idem.hit) return idem.hit;

    if (proposal.status === "paid" || proposal.escrowStatus === "released") {
      const errBody = { ok: false, code: "PROPOSAL_CLOSED", error: "Proposal already paid and released." };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }
    if (proposal.escrowStatus !== "funded") {
      const errBody = { ok: false, code: "ESCROW_NOT_FUNDED", error: "Escrow must be funded before submitting fulfillment proof." };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }
    const attendanceCount = Math.floor(numField(body, "attendanceCount", 0));
    const mediaHashes = Array.isArray(body.mediaHashes) ? body.mediaHashes.map(String).filter(Boolean) : [];
    const receiptUrl = strField(body, "receiptUrl") || undefined;
    if (attendanceCount <= 0 || mediaHashes.length === 0) {
      const errBody = {
        ok: false,
        code: "INCOMPLETE_FULFILLMENT_PROOF",
        error: "attendanceCount > 0 and at least one mediaHash are required.",
      };
      idem.save(400, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 400),
      };
    }
    proposal.proof = {
      attendanceCount,
      mediaHashes,
      ...(receiptUrl ? { receiptUrl } : {}),
      submittedAtMs: nowMs,
    };
    proposal.proofVerified = true;
    proposal.status = "fulfilled";
    proposal.updatedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_sponsorship", "proof.verified", {
      proposalId: id,
      attendanceCount,
    });
    const okBody = { ok: true, proposal };
    idem.save(200, okBody);
    return {
      service: "corp_sponsorship",
      response: jsonResponse(okBody),
      responseSummary: { id, attendanceCount, proofVerified: true },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const releaseMatch = /^\/proposals\/([^/]+)\/release$/.exec(sub);
  if (releaseMatch && method === "POST") {
    const id = decodeURIComponent(releaseMatch[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_sponsorship",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_sponsorship", req, path, body);
    if (idem.hit) return idem.hit;

    if (proposal.escrowStatus !== "funded") {
      const errBody = { ok: false, code: "ESCROW_NOT_FUNDED", error: "Escrow is not funded or already released." };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }
    if (!proposal.proofVerified) {
      const errBody = {
        ok: false,
        code: "PROOF_REQUIRED_BEFORE_RELEASE",
        error: "Verified proof of fulfillment is required before payout release.",
      };
      idem.save(409, errBody);
      return {
        service: "corp_sponsorship",
        response: jsonResponse(errBody, 409),
      };
    }
    // Always settle payout using final negotiatedAmountCents; refund any escrow overpayment.
    const settledCents = proposal.negotiatedAmountCents;
    const refundCents = Math.max(0, proposal.escrowDepositedCents - settledCents);
    proposal.escrowStatus = "released";
    proposal.status = "paid";
    proposal.payoutTransferId = ctx.registry.nextId(ctx.state, "sp_pay");
    proposal.payoutReleasedCents = settledCents;
    if (refundCents > 0) {
      proposal.refundCents = refundCents;
    }
    proposal.updatedAtMs = nowMs;
    st.totalEscrowReleasedCents += settledCents;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_sponsorship", "payout.released", {
      proposalId: id,
      payoutTransferId: proposal.payoutTransferId,
      payoutReleasedCents: settledCents,
      refundCents,
    });
    const okBody = { ok: true, proposal };
    idem.save(200, okBody);
    return {
      service: "corp_sponsorship",
      response: jsonResponse(okBody),
      responseSummary: { id, payoutReleasedCents: settledCents, refundCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "corp_sponsorship",
    response: jsonResponse({ ok: false, error: `Unhandled corp_sponsorship route ${method} ${path}` }, 404),
  };
}
