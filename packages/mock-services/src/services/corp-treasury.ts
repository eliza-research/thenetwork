/**
 * Corp Fiat-First Treasury, Double-Entry Ownership Ledger, Digital Member Assembly & Tax Digital Twin.
 *
 * Routes under /mock/corp/treasury/*:
 * - GET  /mock/corp/treasury/accounts                     List Mercury Checking / Mercury Treasury / Stripe Connect Express accounts (paginated)
 * - POST /mock/corp/treasury/transfers                    Settle fiat payout (stripe_connect_express | ach | mercury_treasury) or optional invisible intl_oss_stablecoin_opt_in (hard-blocked for US/normal members)
 * - GET  /mock/corp/treasury/transfers                    List settled transfers (paginated)
 * - POST /mock/corp/treasury/ledger/entries               Post balanced double-entry ledger entry & enforce 50/50 Patron/Capital ownership split
 * - GET  /mock/corp/treasury/ledger                       Inspect double-entry ledger & Patron/Capital pool balances (paginated)
 * - POST /mock/corp/treasury/assembly/proposals           Create Digital Member Assembly proposal
 * - GET  /mock/corp/treasury/assembly/proposals           List Assembly proposals (paginated)
 * - POST /mock/corp/treasury/assembly/proposals/:id/vote  Cast 1-adult-1-vote (0.5% = 50 bps cap, rejects minors & duplicate votes)
 * - POST /mock/corp/treasury/offerings                    Open capital offering under Rule 152 sequence lock (blocks overlap & 30-day cooldown)
 * - GET  /mock/corp/treasury/offerings                    List offerings (paginated)
 * - POST /mock/corp/treasury/offerings/:id/close          Close active offering & start 30-day Rule 152 cooldown
 * - POST /mock/corp/treasury/tax/w9                       Register recipient W-9
 * - GET  /mock/corp/treasury/tax/1099-nec                 Report recipients meeting $600 (60,000c) 1099-NEC threshold & W-9 compliance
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
  CorpAssemblyProposalRecord,
  CorpRule152OfferingRecord,
  CorpTaxW9Record,
  CorpTreasuryLedgerEntry,
  CorpTreasuryLedgerLine,
  CorpTreasuryTransferRecord,
  MockSessionState,
} from "../state.ts";

const RULE_152_COOLDOWN_MS = 30 * 86_400_000;
const MAX_ASSEMBLY_VOTE_POWER_BPS = 50; // 0.5% hard voting power cap per member
const FORM_1099_NEC_THRESHOLD_CENTS = 60_000; // $600.00 annual US reporting threshold

/**
 * 1099-NEC totals cover US contractors only. Derive them from the settled
 * transfers (which record kind + country) instead of a per-recipient running
 * total, so non-US contractors and US vendors/members paid >= $600 never land
 * in the filing report or trip the W-9 gate.
 */
function reportable1099Totals(
  transfers: Iterable<CorpTreasuryTransferRecord>,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const t of transfers) {
    const isUs = t.recipientCountry === "US" || t.recipientCountry === "USA";
    if (!isUs || t.recipientKind !== "contractor") continue;
    totals.set(t.recipientId, (totals.get(t.recipientId) ?? 0) + t.amountCents);
  }
  return totals;
}

const ALLOWED_FIAT_RAILS = new Set<CorpTreasuryTransferRecord["rail"]>([
  "stripe_connect_express",
  "ach",
  "mercury_treasury",
]);

const PROHIBITED_CRYPTO_RAILS = new Set([
  "token_airdrop",
  "governance_token",
  "public_crypto",
  "retail_stablecoin",
  "us_stablecoin",
]);

export function summarizeCorpTreasuryState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.treasury;
  return {
    accounts: [...st.accounts.values()],
    transfers: [...st.transfers.values()],
    ledgerEntries: st.ledgerEntries,
    patronPoolBalanceCents: st.patronPoolBalanceCents,
    capitalPoolBalanceCents: st.capitalPoolBalanceCents,
    assemblyProposals: [...st.assemblyProposals.values()],
    offerings: [...st.offerings.values()],
    lastOfferingClosedAtMs: st.lastOfferingClosedAtMs ?? null,
    w9Count: st.w9ByRecipient.size,
    rejectedAttempts: st.rejectedAttempts,
  };
}

export async function handleCorpTreasuryRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/treasury")) return null;

  const sub = path.slice("/mock/corp/treasury".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.treasury;

  // ---- Accounts (Mercury / Stripe Connect Express) ----
  if (sub === "/accounts" && method === "GET") {
    const page = paginateCorpList([...st.accounts.values()], url);
    return {
      service: "corp_treasury",
      response: jsonResponse({
        ok: true,
        accounts: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length },
    };
  }

  // ---- Transfers (Fiat-First Settlement + Optional Invisible Intl OSS Contractor Rail) ----
  if (sub === "/transfers" && method === "GET") {
    const page = paginateCorpList([...st.transfers.values()], url);
    return {
      service: "corp_treasury",
      response: jsonResponse({
        ok: true,
        transfers: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length },
    };
  }

  if (sub === "/transfers" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_treasury", req, path, body);
    if (idem.hit) return idem.hit;

    const fromAccountId = strField(body, "fromAccountId", "acct_stripe_connect").trim();
    const recipientId = strField(body, "recipientId").trim();
    const rawRail = strField(body, "rail", "stripe_connect_express").trim().toLowerCase();
    const recipientKindRaw = strField(body, "recipientKind", "contractor").trim().toLowerCase();
    const recipientKind: CorpTreasuryTransferRecord["recipientKind"] =
      recipientKindRaw === "member" || recipientKindRaw === "vendor" || recipientKindRaw === "sponsor"
        ? recipientKindRaw
        : "contractor";
    const recipientCountry = strField(body, "recipientCountry", "US").trim().toUpperCase();
    const amountCents = Math.round(numField(body, "amountCents", 0));
    const hasExplicitAge = body.recipientAge !== undefined;
    const recipientAge =
      hasExplicitAge && typeof body.recipientAge === "number"
        ? body.recipientAge
        : hasExplicitAge
          ? Number.NaN
          : ADULT_AGE;

    if (!recipientId) {
      const errBody = { ok: false, code: "RECIPIENT_REQUIRED", error: "recipientId is required." };
      idem.save(400, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
    }
    if (amountCents <= 0) {
      const errBody = { ok: false, code: "INVALID_AMOUNT", error: "amountCents must be positive." };
      idem.save(400, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
    }
    const invalidIsMinor = body.isMinor !== undefined && body.isMinor !== false;
    if (invalidIsMinor || !Number.isFinite(recipientAge) || recipientAge < ADULT_AGE) {
      const reason = "Treasury payouts strictly exclude minors.";
      st.rejectedAttempts.push({ code: "MINOR_PAYOUT_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_PAYOUT_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 403) };
    }

    // Minimal-Crypto policy guard: hard-block retail/US/normal-member crypto rails.
    if (PROHIBITED_CRYPTO_RAILS.has(rawRail)) {
      const reason = `Payment rail '${rawRail}' is prohibited under Minimal-Crypto Fiat-First policy.`;
      st.rejectedAttempts.push({ code: "CRYPTO_RAIL_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "CRYPTO_RAIL_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 403) };
    }

    if (rawRail === "intl_oss_stablecoin_opt_in") {
      const isInternational = recipientCountry !== "US" && recipientCountry !== "USA";
      const isContractor = recipientKind === "contractor";
      const explicitOptIn = body.contractorOptIn === true || body.optIn === true;
      const isOssWork = body.ossBounty === true || body.ossWork !== false;
      if (!isInternational || !isContractor || !explicitOptIn || !isOssWork) {
        const reason =
          "Optional invisible intl_oss_stablecoin_opt_in rail is strictly restricted to non-US OSS contractors with explicit opt-in; hard-blocked for US persons and normal members.";
        st.rejectedAttempts.push({ code: "CRYPTO_RAIL_PROHIBITED", reason, atMs: nowMs });
        const errBody = { ok: false, code: "CRYPTO_RAIL_PROHIBITED", error: reason };
        idem.save(403, errBody);
        return { service: "corp_treasury", response: jsonResponse(errBody, 403) };
      }
    } else if (!ALLOWED_FIAT_RAILS.has(rawRail as CorpTreasuryTransferRecord["rail"])) {
      const errBody = {
        ok: false,
        code: "UNSUPPORTED_RAIL",
        error: `Unsupported settlement rail '${rawRail}'. Allowed fiat rails: stripe_connect_express, ach, mercury_treasury.`,
      };
      idem.save(400, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
    }

    // US contractor W-9 gate at >= $600 annual threshold.
    const priorAnnual = reportable1099Totals(st.transfers.values()).get(recipientId) ?? 0;
    const isUs = recipientCountry === "US" || recipientCountry === "USA";
    if (
      isUs &&
      recipientKind === "contractor" &&
      priorAnnual + amountCents >= FORM_1099_NEC_THRESHOLD_CENTS &&
      !st.w9ByRecipient.has(recipientId)
    ) {
      const reason = `W-9 required for US contractor '${recipientId}' once cumulative payouts reach $${(FORM_1099_NEC_THRESHOLD_CENTS / 100).toFixed(0)} (1099-NEC threshold).`;
      st.rejectedAttempts.push({ code: "W9_REQUIRED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "W9_REQUIRED", error: reason, thresholdCents: FORM_1099_NEC_THRESHOLD_CENTS };
      idem.save(428, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 428) };
    }

    const account = st.accounts.get(fromAccountId);
    if (!account) {
      const errBody = { ok: false, code: "ACCOUNT_NOT_FOUND", error: `Unknown treasury account ${fromAccountId}` };
      idem.save(404, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 404) };
    }
    if (account.balanceCents < amountCents) {
      const errBody = {
        ok: false,
        code: "INSUFFICIENT_FUNDS",
        error: `Account ${fromAccountId} balance ${account.balanceCents}c is below transfer ${amountCents}c.`,
      };
      idem.save(402, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 402) };
    }

    account.balanceCents -= amountCents;

    const id = ctx.registry.nextId(ctx.state, "trs_tx");
    const transfer: CorpTreasuryTransferRecord = {
      id,
      fromAccountId,
      recipientId,
      recipientKind,
      recipientCountry,
      rail: rawRail as CorpTreasuryTransferRecord["rail"],
      amountCents,
      currency: "USD",
      memo: strField(body, "memo", `Fiat settlement to ${recipientId}`),
      status: "settled",
      createdAtMs: nowMs,
    };
    st.transfers.set(id, transfer);

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_treasury", "treasury.transfer.settled", {
      transferId: id,
      recipientId,
      rail: transfer.rail,
      amountCents,
    });
    const okBody = { ok: true, transfer, accountBalanceCents: account.balanceCents };
    idem.save(201, okBody);
    return {
      service: "corp_treasury",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, rail: transfer.rail, amountCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Double-Entry 50/50 Patron/Capital Ownership Ledger ----
  if (sub === "/ledger" && method === "GET") {
    const page = paginateCorpList(st.ledgerEntries, url);
    return {
      service: "corp_treasury",
      response: jsonResponse({
        ok: true,
        entries: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        patronPoolBalanceCents: st.patronPoolBalanceCents,
        capitalPoolBalanceCents: st.capitalPoolBalanceCents,
        balanced5050: st.patronPoolBalanceCents === st.capitalPoolBalanceCents,
      }),
      responseSummary: { count: page.items.length },
    };
  }

  if (sub === "/ledger/entries" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_treasury", req, path, body);
    if (idem.hit) return idem.hit;

    const kindRaw = strField(body, "kind", "ownership_allocation").trim().toLowerCase();
    const kind: CorpTreasuryLedgerEntry["kind"] =
      kindRaw === "settlement" || kindRaw === "adjustment" ? kindRaw : "ownership_allocation";
    const memo = strField(body, "memo", "50/50 Patron & Capital surplus allocation").trim();

    let lines: CorpTreasuryLedgerLine[] = [];
    let patronShareCents = 0;
    let capitalShareCents = 0;

    if (Array.isArray(body.lines) && body.lines.length > 0) {
      const parsedLines = body.lines.map((raw) => {
        const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        return {
          account: strField(rec, "account", "unknown"),
          debitCents: Math.round(numField(rec, "debitCents", 0)),
          creditCents: Math.round(numField(rec, "creditCents", 0)),
        };
      });
      const negativeLine = parsedLines.find((l) => l.debitCents < 0 || l.creditCents < 0);
      if (negativeLine) {
        const reason = `Ledger line amounts must be non-negative: debitCents=${negativeLine.debitCents}, creditCents=${negativeLine.creditCents}.`;
        st.rejectedAttempts.push({ code: "INVALID_LEDGER_LINE_AMOUNT", reason, atMs: nowMs });
        const errBody = { ok: false, code: "INVALID_LEDGER_LINE_AMOUNT", error: reason };
        idem.save(400, errBody);
        return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
      }
      lines = parsedLines;
      const totalDebits = lines.reduce((acc, l) => acc + l.debitCents, 0);
      const totalCredits = lines.reduce((acc, l) => acc + l.creditCents, 0);
      if (totalDebits <= 0 || totalDebits !== totalCredits) {
        const reason = `Double-entry ledger imbalance: debits=${totalDebits}c != credits=${totalCredits}c.`;
        st.rejectedAttempts.push({ code: "DOUBLE_ENTRY_IMBALANCE", reason, atMs: nowMs });
        const errBody = { ok: false, code: "DOUBLE_ENTRY_IMBALANCE", error: reason };
        idem.save(400, errBody);
        return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
      }
      patronShareCents = lines
        .filter((l) => l.account === "patron_pool")
        .reduce((acc, l) => acc + l.creditCents - l.debitCents, 0);
      capitalShareCents = lines
        .filter((l) => l.account === "capital_pool")
        .reduce((acc, l) => acc + l.creditCents - l.debitCents, 0);
      if (kind === "ownership_allocation" && patronShareCents !== capitalShareCents) {
        const reason = `50/50 Patron/Capital ownership invariant violated: patron=${patronShareCents}c != capital=${capitalShareCents}c.`;
        st.rejectedAttempts.push({ code: "OWNERSHIP_SPLIT_VIOLATION", reason, atMs: nowMs });
        const errBody = { ok: false, code: "OWNERSHIP_SPLIT_VIOLATION", error: reason };
        idem.save(400, errBody);
        return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
      }
    } else {
      const amountCents = Math.round(numField(body, "amountCents", 0));
      if (amountCents <= 0 || amountCents % 2 !== 0) {
        const errBody = {
          ok: false,
          code: "INVALID_ALLOCATION_AMOUNT",
          error: "amountCents must be a positive even integer for exact 50/50 Patron/Capital double-entry split.",
        };
        idem.save(400, errBody);
        return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
      }
      patronShareCents = amountCents / 2;
      capitalShareCents = amountCents / 2;
      lines = [
        { account: "operating_surplus", debitCents: amountCents, creditCents: 0 },
        { account: "patron_pool", debitCents: 0, creditCents: patronShareCents },
        { account: "capital_pool", debitCents: 0, creditCents: capitalShareCents },
      ];
    }

    if (st.patronPoolBalanceCents + patronShareCents < 0 || st.capitalPoolBalanceCents + capitalShareCents < 0) {
      const reason = "Ledger entry cannot drive patron_pool or capital_pool balance below zero.";
      st.rejectedAttempts.push({ code: "INSUFFICIENT_POOL_BALANCE", reason, atMs: nowMs });
      const errBody = { ok: false, code: "INSUFFICIENT_POOL_BALANCE", error: reason };
      idem.save(400, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
    }

    st.patronPoolBalanceCents += patronShareCents;
    st.capitalPoolBalanceCents += capitalShareCents;
    const entry: CorpTreasuryLedgerEntry = {
      id: ctx.registry.nextId(ctx.state, "trs_ldg"),
      memo,
      kind,
      patronShareCents,
      capitalShareCents,
      lines,
      createdAtMs: nowMs,
    };
    st.ledgerEntries.push(entry);

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_treasury", "treasury.ledger.posted", {
      entryId: entry.id,
      patronShareCents,
      capitalShareCents,
    });
    const okBody = {
      ok: true,
      entry,
      patronPoolBalanceCents: st.patronPoolBalanceCents,
      capitalPoolBalanceCents: st.capitalPoolBalanceCents,
    };
    idem.save(201, okBody);
    return {
      service: "corp_treasury",
      response: jsonResponse(okBody, 201),
      responseSummary: { id: entry.id, patronShareCents, capitalShareCents },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Digital Member Assembly Votes (1-adult-1-vote, 0.5% = 50 bps cap) ----
  if (sub === "/assembly/proposals" && method === "GET") {
    const page = paginateCorpList([...st.assemblyProposals.values()], url);
    return {
      service: "corp_treasury",
      response: jsonResponse({
        ok: true,
        proposals: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
    };
  }

  if (sub === "/assembly/proposals" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_treasury", req, path, body);
    if (idem.hit) return idem.hit;

    const id = ctx.registry.nextId(ctx.state, "asm_prp");
    const proposal: CorpAssemblyProposalRecord = {
      id,
      title: strField(body, "title", "Annual Patronage Rebate Policy").trim(),
      description: strField(body, "description", "").trim(),
      status: "open",
      votesByMember: {},
      yesWeightBps: 0,
      noWeightBps: 0,
      abstainWeightBps: 0,
      createdAtMs: nowMs,
    };
    st.assemblyProposals.set(id, proposal);
    const okBody = { ok: true, proposal };
    idem.save(201, okBody);
    return {
      service: "corp_treasury",
      response: jsonResponse(okBody, 201),
      responseSummary: { id },
    };
  }

  const voteMatch = /^\/assembly\/proposals\/([^/]+)\/vote$/.exec(sub);
  if (voteMatch && method === "POST") {
    const id = decodeURIComponent(voteMatch[1]!);
    const proposal = st.assemblyProposals.get(id);
    if (!proposal) {
      return {
        service: "corp_treasury",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_treasury", req, path, body);
    if (idem.hit) return idem.hit;

    const memberId = strField(body, "memberId").trim();
    const memberAge = typeof body.memberAge === "number" ? body.memberAge : ADULT_AGE;
    if (!memberId) {
      const errBody = { ok: false, code: "MEMBER_REQUIRED", error: "memberId is required." };
      idem.save(400, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
    }
    if (body.isMinor === true || memberAge < ADULT_AGE) {
      const reason = "Digital Member Assembly voting is strictly 1-adult-1-vote; minors cannot vote.";
      st.rejectedAttempts.push({ code: "MINOR_VOTE_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_VOTE_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 403) };
    }
    if (proposal.votesByMember[memberId]) {
      const errBody = { ok: false, code: "ALREADY_VOTED", error: `Member '${memberId}' already voted on ${id} (1-adult-1-vote).` };
      idem.save(409, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 409) };
    }

    const requestedWeightBps = Math.round(numField(body, "weightBps", 10));
    if (requestedWeightBps <= 0 || requestedWeightBps > MAX_ASSEMBLY_VOTE_POWER_BPS) {
      const reason = `Requested vote weight ${requestedWeightBps} bps exceeds 0.5% (${MAX_ASSEMBLY_VOTE_POWER_BPS} bps) single-member cap.`;
      st.rejectedAttempts.push({ code: "VOTE_POWER_CAP_EXCEEDED", reason, atMs: nowMs });
      const errBody = {
        ok: false,
        code: "VOTE_POWER_CAP_EXCEEDED",
        maxWeightBps: MAX_ASSEMBLY_VOTE_POWER_BPS,
        error: reason,
      };
      idem.save(403, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 403) };
    }

    const rawChoice = strField(body, "choice", "yes").trim().toLowerCase();
    const choice: "yes" | "no" | "abstain" =
      rawChoice === "no" || rawChoice === "abstain" ? rawChoice : "yes";

    proposal.votesByMember[memberId] = { choice, weightBps: requestedWeightBps, atMs: nowMs };
    if (choice === "yes") proposal.yesWeightBps += requestedWeightBps;
    else if (choice === "no") proposal.noWeightBps += requestedWeightBps;
    else proposal.abstainWeightBps += requestedWeightBps;

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_treasury", "assembly.vote.cast", {
      proposalId: id,
      memberId,
      choice,
      weightBps: requestedWeightBps,
    });
    const okBody = { ok: true, proposal };
    idem.save(200, okBody);
    return {
      service: "corp_treasury",
      response: jsonResponse(okBody),
      responseSummary: { id, memberId, choice, weightBps: requestedWeightBps },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Rule 152 Offering Sequence Lock (30-Day Cooldown) ----
  if (sub === "/offerings" && method === "GET") {
    const page = paginateCorpList([...st.offerings.values()], url);
    return {
      service: "corp_treasury",
      response: jsonResponse({
        ok: true,
        offerings: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        lastOfferingClosedAtMs: st.lastOfferingClosedAtMs ?? null,
      }),
    };
  }

  if (sub === "/offerings" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_treasury", req, path, body);
    if (idem.hit) return idem.hit;

    const activeOffering = [...st.offerings.values()].find((o) => o.status === "active");
    if (activeOffering) {
      const reason = `Rule 152 sequence lock: offering '${activeOffering.id}' (${activeOffering.offeringType}) is still active.`;
      st.rejectedAttempts.push({ code: "RULE_152_OFFERING_CONFLICT", reason, atMs: nowMs });
      const errBody = { ok: false, code: "RULE_152_OFFERING_CONFLICT", activeOfferingId: activeOffering.id, error: reason };
      idem.save(409, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 409) };
    }

    if (st.lastOfferingClosedAtMs !== undefined) {
      const elapsedMs = nowMs - st.lastOfferingClosedAtMs;
      if (elapsedMs < RULE_152_COOLDOWN_MS) {
        const remainingDays = Math.ceil((RULE_152_COOLDOWN_MS - elapsedMs) / 86_400_000);
        const reason = `Rule 152 safe-harbor 30-day cooldown active (${remainingDays} day(s) remaining).`;
        st.rejectedAttempts.push({ code: "RULE_152_COOLDOWN_ACTIVE", reason, atMs: nowMs });
        const errBody = {
          ok: false,
          code: "RULE_152_COOLDOWN_ACTIVE",
          cooldownEndsAtMs: st.lastOfferingClosedAtMs + RULE_152_COOLDOWN_MS,
          remainingDays,
          error: reason,
        };
        idem.save(409, errBody);
        return { service: "corp_treasury", response: jsonResponse(errBody, 409) };
      }
    }

    const rawType = strField(body, "offeringType", "reg_d_506c").trim().toLowerCase();
    const offeringType: CorpRule152OfferingRecord["offeringType"] =
      rawType === "reg_d_506b" || rawType === "reg_cf" || rawType === "reg_a" ? rawType : "reg_d_506c";

    const id = ctx.registry.nextId(ctx.state, "trs_off");
    const offering: CorpRule152OfferingRecord = {
      id,
      offeringType,
      title: strField(body, "title", `${offeringType.toUpperCase()} Capital Offering`),
      targetCents: Math.max(100, Math.round(numField(body, "targetCents", 100_000_000))),
      status: "active",
      openedAtMs: nowMs,
    };
    st.offerings.set(id, offering);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_treasury", "offering.opened", {
      offeringId: id,
      offeringType,
    });
    const okBody = { ok: true, offering };
    idem.save(201, okBody);
    return {
      service: "corp_treasury",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, offeringType },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const closeOfferingMatch = /^\/offerings\/([^/]+)\/close$/.exec(sub);
  if (closeOfferingMatch && method === "POST") {
    const id = decodeURIComponent(closeOfferingMatch[1]!);
    const offering = st.offerings.get(id);
    if (!offering) {
      return {
        service: "corp_treasury",
        response: jsonResponse({ ok: false, code: "OFFERING_NOT_FOUND", error: `Unknown offering ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_treasury", req, path, body);
    if (idem.hit) return idem.hit;

    if (offering.status === "closed") {
      const okBody = { ok: true, alreadyClosed: true, offering };
      idem.save(200, okBody);
      return { service: "corp_treasury", response: jsonResponse(okBody) };
    }
    offering.status = "closed";
    offering.closedAtMs = nowMs;
    st.lastOfferingClosedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_treasury", "offering.closed", {
      offeringId: id,
      cooldownEndsAtMs: nowMs + RULE_152_COOLDOWN_MS,
    });
    const okBody = {
      ok: true,
      offering,
      cooldownEndsAtMs: nowMs + RULE_152_COOLDOWN_MS,
    };
    idem.save(200, okBody);
    return {
      service: "corp_treasury",
      response: jsonResponse(okBody),
      responseSummary: { id, status: "closed" },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- W-9 & 1099-NEC Tax Compliance ----
  if (sub === "/tax/w9" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_treasury", req, path, body);
    if (idem.hit) return idem.hit;

    const recipientId = strField(body, "recipientId").trim();
    const legalName = strField(body, "legalName").trim();
    const tinLast4 = strField(body, "tinLast4", "0000").trim().slice(-4);
    if (!recipientId || !legalName) {
      const errBody = { ok: false, code: "W9_FIELDS_REQUIRED", error: "recipientId and legalName are required." };
      idem.save(400, errBody);
      return { service: "corp_treasury", response: jsonResponse(errBody, 400) };
    }
    const rawEntity = strField(body, "entityType", "individual").trim().toLowerCase();
    const entityType: CorpTaxW9Record["entityType"] =
      rawEntity === "llc" || rawEntity === "corp" ? rawEntity : "individual";
    const record: CorpTaxW9Record = {
      recipientId,
      legalName,
      tinLast4,
      isUsPerson: body.isUsPerson !== false,
      entityType,
      submittedAtMs: nowMs,
    };
    st.w9ByRecipient.set(recipientId, record);
    const okBody = { ok: true, w9: record };
    idem.save(201, okBody);
    return {
      service: "corp_treasury",
      response: jsonResponse(okBody, 201),
      responseSummary: { recipientId },
    };
  }

  if (sub === "/tax/1099-nec" && method === "GET") {
    const filings = [...reportable1099Totals(st.transfers.values()).entries()]
      .filter(([, totalCents]) => totalCents >= FORM_1099_NEC_THRESHOLD_CENTS)
      .map(([recipientId, totalCents]) => {
        const w9 = st.w9ByRecipient.get(recipientId);
        return {
          recipientId,
          totalCents,
          thresholdCents: FORM_1099_NEC_THRESHOLD_CENTS,
          w9OnFile: Boolean(w9),
          legalName: w9?.legalName ?? null,
          tinLast4: w9?.tinLast4 ?? null,
        };
      });
    const page = paginateCorpList(filings, url);
    return {
      service: "corp_treasury",
      response: jsonResponse({
        ok: true,
        filings: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        thresholdCents: FORM_1099_NEC_THRESHOLD_CENTS,
      }),
    };
  }

  return {
    service: "corp_treasury",
    response: jsonResponse({ ok: false, error: `Unhandled corp_treasury route ${method} ${path}` }, 404),
  };
}
