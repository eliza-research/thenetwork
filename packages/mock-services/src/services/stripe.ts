/**
 * Stripe Connect & Stripe Treasury Digital Twin (ZERO Stripe Issuing — pruned per Pareto plan).
 *
 * Routes:
 * - POST/GET /ops/stripe/v1/accounts
 * - POST/GET /ops/stripe/v1/customers
 * - POST/GET /ops/stripe/v1/payment_intents
 * - POST/GET /ops/stripe/v1/transfers
 * - POST/GET /ops/stripe/v1/treasury/financial_accounts
 * - POST/GET /ops/stripe/v1/treasury/inbound_transfers
 * - POST/GET /ops/stripe/v1/treasury/outbound_payments (enforces 402 insufficient_funds guard)
 * - POST     /ops/stripe/v1/webhook_endpoints (register Stripe-Signature signed webhook targets)
 */

import { createHmac } from "node:crypto";
import {
  jsonResponse,
  numField,
  parseFormBody,
  parseJsonBody,
  sha256Hex,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  MockSessionState,
  StripeTransferRecord as StateStripeTransferRecord,
  StripeTransferReversalRecord,
} from "../state.ts";

export interface StripeAccountRecord {
  id: string;
  object: "account";
  type: "express" | "standard" | "custom";
  country: string;
  email: string;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  created: number;
}

export type StripeTransferRecord = StateStripeTransferRecord;

export interface StripeTreasuryAccountRecord {
  id: string;
  object: "treasury.financial_account";
  currency: string;
  balanceCents: number;
  pendingCents: number;
  status: "open" | "closed";
  created: number;
}

export interface StripeOutboundPaymentRecord {
  id: string;
  object: "treasury.outbound_payment";
  financial_account: string;
  amount: number;
  currency: string;
  destination_payment_method: string;
  description: string;
  status: "posted" | "processing" | "failed" | "canceled";
  created: number;
}

export interface StripeWebhookTarget {
  id: string;
  url: string;
  secret: string;
  enabled_events: string[];
  active: boolean;
}

export interface StripeTwinState {
  accounts: Map<string, StripeAccountRecord>;
  customers: Map<string, Record<string, unknown>>;
  paymentIntents: Map<string, Record<string, unknown>>;
  refunds: Map<string, Record<string, unknown>>;
  payouts: Map<string, Record<string, unknown>>;
  transfers: Map<string, StripeTransferRecord>;
  financialAccounts: Map<string, StripeTreasuryAccountRecord>;
  outboundPayments: Map<string, StripeOutboundPaymentRecord>;
  webhookTargets: Map<string, StripeWebhookTarget>;
  idempotency: Map<string, { bodyHash: string; status: number; body: Record<string, unknown> }>;
  dispatchedWebhooks: Array<{ eventId: string; type: string; url: string; ok: boolean; status: number }>;
}

const stripeStates = new WeakMap<MockSessionState, StripeTwinState>();

export function signStripePayload(secret: string, timestampSec: number, rawBody: string): string {
  const sig = createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`).digest("hex");
  return `t=${timestampSec},v1=${sig}`;
}

export function createStripeTwinState(startMs = Date.UTC(2026, 10, 1, 14, 0, 0)): StripeTwinState {
  const created = Math.floor(startMs / 1000);
  const financialAccounts = new Map<string, StripeTreasuryAccountRecord>();
  financialAccounts.set("fa_default_ops", {
    id: "fa_default_ops",
    object: "treasury.financial_account",
    currency: "usd",
    balanceCents: 2_500_000, // $25,000.00 default seeded operating balance
    pendingCents: 0,
    status: "open",
    created,
  });
  const accounts = new Map<string, StripeAccountRecord>();
  accounts.set("acct_mock", {
    id: "acct_mock",
    object: "account",
    type: "express",
    country: "US",
    email: "worker@ntwrk.test",
    charges_enabled: true,
    payouts_enabled: true,
    created,
  });
  return {
    accounts,
    customers: new Map(),
    paymentIntents: new Map(),
    refunds: new Map(),
    payouts: new Map(),
    transfers: new Map(),
    financialAccounts,
    outboundPayments: new Map(),
    webhookTargets: new Map(),
    idempotency: new Map(),
    dispatchedWebhooks: [],
  };
}

export function getStripeTwinState(state: MockSessionState): StripeTwinState {
  const attached = (state as { stripeState?: StripeTwinState }).stripeState;
  if (attached) return attached;
  let s = stripeStates.get(state);
  if (!s) {
    s = createStripeTwinState(state.startMs);
    stripeStates.set(state, s);
  }
  return s;
}

export function registerStripeWebhook(
  state: MockSessionState,
  input: { id?: string; url: string; secret: string; events?: string[] },
): StripeWebhookTarget {
  const st = getStripeTwinState(state);
  const id = input.id || `we_${state.seed}_${st.webhookTargets.size + 1}`;
  const enabledEvents = input.events && input.events.length > 0 ? input.events : ["*"];
  const target: StripeWebhookTarget = {
    id,
    url: input.url,
    secret: input.secret,
    enabled_events: enabledEvents,
    active: true,
  };
  st.webhookTargets.set(id, target);
  state.webhooks.set(id, {
    id,
    service: "stripe",
    url: target.url,
    secret: target.secret,
    events: [...enabledEvents],
    active: target.active,
  });
  return target;
}

export function summarizeStripeState(state: MockSessionState): Record<string, unknown> {
  const st = getStripeTwinState(state);
  return {
    balanceCents: state.stripeBalanceCents,
    accounts: [...st.accounts.values()],
    customers: [...st.customers.values()],
    paymentIntents: [...st.paymentIntents.values()],
    refunds: [...st.refunds.values()],
    payouts: [...st.payouts.values()],
    transfers: [...state.stripeTransfers.values()],
    financialAccounts: [...st.financialAccounts.values()],
    outboundPayments: [...st.outboundPayments.values()],
    webhookTargets: [...st.webhookTargets.values()].map(({ secret: _s, ...rest }) => rest),
    dispatchedWebhooks: st.dispatchedWebhooks.slice(-50),
  };
}

async function emitStripeEvent(
  ctx: ServiceContext,
  eventType: string,
  dataObject: Record<string, unknown>,
): Promise<string[]> {
  const st = getStripeTwinState(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const tsSec = Math.floor(nowMs / 1000);
  const eventId = ctx.registry.nextId(ctx.state, "evt_str");
  const eventPayload = {
    id: eventId,
    object: "event",
    api_version: "2025-02-24.acacia",
    created: tsSec,
    type: eventType,
    data: { object: dataObject },
  };
  const deliveries = await ctx.webhooks.dispatch(ctx.state, "stripe", eventType, eventPayload);
  for (const d of deliveries) {
    st.dispatchedWebhooks.push({
      eventId: d.deliveryId,
      type: eventType,
      url: d.url,
      ok: d.ok,
      status: d.status,
    });
  }
  if (st.dispatchedWebhooks.length > 500) {
    st.dispatchedWebhooks.splice(0, st.dispatchedWebhooks.length - 500);
  }
  return deliveries.map((d) => d.deliveryId);
}

async function parseStripeBody(req: Request): Promise<Record<string, unknown>> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("application/json")) {
    return parseJsonBody(req);
  }
  const flat = await parseFormBody(req);
  const out: Record<string, unknown> = { ...flat };
  const nestedMeta: Record<string, string> = {};
  for (const [k, v] of Object.entries(flat)) {
    const metaMatch = /^metadata\[([^\]]+)\]$/.exec(k);
    if (metaMatch?.[1]) {
      nestedMeta[metaMatch[1]] = v;
    }
  }
  if (Object.keys(nestedMeta).length > 0) {
    out.metadata = nestedMeta;
  }
  return out;
}

const STRIPE_RATE_LIMIT = { limit: 200, windowMs: 60_000 };

export async function handleStripeRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/ops/stripe/v1")) return null;

  const subPath = path.slice("/ops/stripe/v1".length) || "/";
  const nowMs = ctx.registry.clock.now();
  const created = Math.floor(nowMs / 1000);
  const st = getStripeTwinState(ctx.state);

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "stripe", `stripe:${req.method}`, path, nowMs, STRIPE_RATE_LIMIT);
  const headers: Record<string, string> = {
    "x-ratelimit-limit": String(rl.result.limit),
    "x-ratelimit-remaining": String(rl.result.remaining),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec };

  if (!rl.result.allowed) {
    return {
      service: "stripe",
      response: jsonResponse({ error: { type: "rate_limit_error", message: "Stripe rate limit exceeded" } }, 429, headers),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  // Reject any pruned Stripe Issuing routes explicitly so nothing silently relies on Issuing.
  if (subPath.startsWith("/issuing")) {
    return {
      service: "stripe",
      response: jsonResponse({ error: { type: "invalid_request_error", message: "Stripe Issuing is not enabled" } }, 404, headers),
      rateLimit: rateMeta,
    };
  }

  const body = req.method === "GET" || req.method === "HEAD" ? {} : await parseStripeBody(req);
  const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
  const bodyHash = idempotencyKey ? sha256Hex(JSON.stringify({ subPath, body })) : "";

  if (idempotencyKey && req.method === "POST") {
    const prev = st.idempotency.get(idempotencyKey);
    if (prev) {
      if (prev.bodyHash !== bodyHash) {
        return {
          service: "stripe",
          response: jsonResponse(
            {
              error: {
                type: "idempotency_error",
                code: "idempotency_key_in_use",
                message: "Keys for idempotent requests can only be used with the same parameters they were first used with.",
              },
            },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      return {
        service: "stripe",
        response: jsonResponse(prev.body, prev.status, { ...headers, "idempotent-replayed": "true" }),
        responseSummary: { replayed: true },
        rateLimit: rateMeta,
      };
    }
  }

  const recordIdempotent = (status: number, respBody: Record<string, unknown>) => {
    if (idempotencyKey) {
      st.idempotency.set(idempotencyKey, { bodyHash, status, body: respBody });
    }
  };

  // ---- Connect Accounts ----
  if (subPath === "/accounts") {
    if (req.method === "GET") {
      return {
        service: "stripe",
        response: jsonResponse({ object: "list", data: [...st.accounts.values()], has_more: false }, 200, headers),
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST") {
      const id = ctx.registry.nextId(ctx.state, "acct");
      const acct: StripeAccountRecord = {
        id,
        object: "account",
        type: (strField(body, "type", "express") as StripeAccountRecord["type"]),
        country: strField(body, "country", "US").toUpperCase(),
        email: strField(body, "email", `${id}@ntwrk.test`),
        charges_enabled: true,
        payouts_enabled: true,
        created,
      };
      st.accounts.set(id, acct);
      const resp = acct as unknown as Record<string, unknown>;
      recordIdempotent(200, resp);
      const hooks = await emitStripeEvent(ctx, "account.updated", resp);
      return {
        service: "stripe",
        response: jsonResponse(resp, 200, headers),
        responseSummary: { id },
        rateLimit: rateMeta,
        ...(hooks.length ? { webhookTriggered: hooks } : {}),
      };
    }
  }

  const acctGet = /^\/accounts\/([^/]+)$/.exec(subPath);
  if (acctGet && req.method === "GET") {
    const acct = st.accounts.get(decodeURIComponent(acctGet[1]!));
    if (!acct) {
      return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: "No such account" } }, 404, headers), rateLimit: rateMeta };
    }
    return { service: "stripe", response: jsonResponse(acct, 200, headers), rateLimit: rateMeta };
  }

  // ---- Customers ----
  if (subPath === "/customers") {
    if (req.method === "GET") {
      return { service: "stripe", response: jsonResponse({ object: "list", data: [...st.customers.values()], has_more: false }, 200, headers), rateLimit: rateMeta };
    }
    if (req.method === "POST") {
      const id = ctx.registry.nextId(ctx.state, "cus");
      const customer = {
        id,
        object: "customer",
        email: strField(body, "email", `${id}@ntwrk.test`),
        name: strField(body, "name", "Customer"),
        created,
      };
      st.customers.set(id, customer);
      recordIdempotent(200, customer);
      return { service: "stripe", response: jsonResponse(customer, 200, headers), responseSummary: { id }, rateLimit: rateMeta };
    }
  }

  if (subPath === "/payment_intents" && req.method === "GET") {
      const customerFilter = url.searchParams.get("customer")?.trim() || "";
      const filtered = [...st.paymentIntents.values()].filter((pi) => !customerFilter || pi.customer === customerFilter);
            const limitParam = Number(url.searchParams.get("limit") ?? "100") || 100;
            const limit = Math.max(1, Math.min(100, Math.floor(limitParam)));
            const startingAfter = url.searchParams.get("starting_after")?.trim() || "";
            const endingBefore = url.searchParams.get("ending_before")?.trim() || "";
            let startIndex = 0;
            let endIndex = filtered.length;
            if (startingAfter) {
              const cursorIndex = filtered.findIndex((pi) => pi.id === startingAfter);
              if (cursorIndex < 0) {
                return {
                  service: "stripe",
                  response: jsonResponse(
                    { error: { type: "invalid_request_error", code: "resource_missing", message: "No such payment_intent: '" + startingAfter + "'" } },
                    400,
                    headers,
                  ),
                  rateLimit: rateMeta,
                };
              }
              startIndex = cursorIndex + 1;
            }
            if (endingBefore) {
              const cursorIndex = filtered.findIndex((pi) => pi.id === endingBefore);
              if (cursorIndex < 0) {
                return {
                  service: "stripe",
                  response: jsonResponse(
                    { error: { type: "invalid_request_error", code: "resource_missing", message: "No such payment_intent: '" + endingBefore + "'" } },
                    400,
                    headers,
                  ),
                  rateLimit: rateMeta,
                };
              }
              endIndex = cursorIndex;
            }
            const backward = Boolean(endingBefore && !startingAfter);
            const pageStart = backward ? Math.max(startIndex, endIndex - limit) : startIndex;
            const pageEnd = backward ? endIndex : Math.min(endIndex, startIndex + limit);
            const data = filtered.slice(pageStart, Math.max(pageStart, pageEnd));
            const hasMore = backward ? pageStart > 0 : pageEnd < filtered.length;
            return {
              service: "stripe",
          response: jsonResponse({ object: "list", data, has_more: hasMore }, 200, headers),
      rateLimit: rateMeta,
    };
  }

  if (subPath === "/payment_intents" && req.method === "POST") {
    const amount = Math.round(numField(body, "amount", 0));
    if (amount <= 0) {
      return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: "amount must be positive" } }, 400, headers), rateLimit: rateMeta };
    }
    const id = ctx.registry.nextId(ctx.state, "pi");
    const pi = {
      id,
      object: "payment_intent",
      amount,
      currency: strField(body, "currency", "usd"),
        customer: strField(body, "customer", "") || null,
      status: body.confirm === "true" || body.confirm === true ? "succeeded" : "requires_confirmation",
      created,
    };
    st.paymentIntents.set(id, pi);
    recordIdempotent(200, pi);
    const hooks = pi.status === "succeeded" ? await emitStripeEvent(ctx, "payment_intent.succeeded", pi) : [];
    return {
      service: "stripe",
      response: jsonResponse(pi, 200, headers),
      responseSummary: { id, amount, status: pi.status },
      rateLimit: rateMeta,
      ...(hooks.length ? { webhookTriggered: hooks } : {}),
    };
  }

  const piGetMatch = /^\/payment_intents\/([^/]+)$/.exec(subPath);
  if (piGetMatch && req.method === "GET") {
    const pi = st.paymentIntents.get(decodeURIComponent(piGetMatch[1]!));
    if (!pi) {
      return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: "No such payment_intent" } }, 404, headers), rateLimit: rateMeta };
    }
    return { service: "stripe", response: jsonResponse(pi, 200, headers), rateLimit: rateMeta };
  }

  const piConfirmMatch = /^\/payment_intents\/([^/]+)\/confirm$/.exec(subPath);
  if (piConfirmMatch && req.method === "POST") {
    const id = decodeURIComponent(piConfirmMatch[1]!);
    const pi = st.paymentIntents.get(id);
    if (!pi) {
      return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: `No such payment_intent: ${id}` } }, 404, headers), rateLimit: rateMeta };
    }
    pi.status = "succeeded";
    recordIdempotent(200, pi);
    const hooks = await emitStripeEvent(ctx, "payment_intent.succeeded", pi);
    return {
      service: "stripe",
      response: jsonResponse(pi, 200, headers),
      responseSummary: { id, status: "succeeded" },
      rateLimit: rateMeta,
      ...(hooks.length ? { webhookTriggered: hooks } : {}),
    };
  }

  if (subPath === "/refunds") {
    if (req.method === "GET") {
      return {
        service: "stripe",
        response: jsonResponse({ object: "list", data: [...st.refunds.values()], has_more: false }, 200, headers),
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST") {
      const piId = strField(body, "payment_intent");
      const pi = piId ? st.paymentIntents.get(piId) : undefined;
      const defaultAmount = typeof pi?.amount === "number" ? pi.amount : 0;
      const amount = Math.round(numField(body, "amount", defaultAmount));
      if (amount <= 0) {
        return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: "refund amount must be positive" } }, 400, headers), rateLimit: rateMeta };
      }
      const id = ctx.registry.nextId(ctx.state, "re");
      const refund: Record<string, unknown> = {
        id,
        object: "refund",
        amount,
        currency: strField(body, "currency", typeof pi?.currency === "string" ? pi.currency : "usd"),
        payment_intent: piId || null,
        reason: strField(body, "reason", "requested_by_customer"),
        status: "succeeded",
        created,
      };
      st.refunds.set(id, refund);
      recordIdempotent(200, refund);
      const hooks = await emitStripeEvent(ctx, "charge.refunded", refund);
      return {
        service: "stripe",
        response: jsonResponse(refund, 200, headers),
        responseSummary: { id, amount, status: "succeeded" },
        rateLimit: rateMeta,
        ...(hooks.length ? { webhookTriggered: hooks } : {}),
      };
    }
  }

  if (subPath === "/payouts") {
    if (req.method === "GET") {
      return {
        service: "stripe",
        response: jsonResponse({ object: "list", data: [...st.payouts.values()], has_more: false }, 200, headers),
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST") {
      const amount = Math.round(numField(body, "amount", 0));
      if (amount <= 0) {
        return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: "payout amount must be positive" } }, 400, headers), rateLimit: rateMeta };
      }
      if (amount > ctx.state.stripeBalanceCents) {
        return {
          service: "stripe",
          response: jsonResponse({ error: { type: "invalid_request_error", code: "balance_insufficient", message: "Insufficient funds in balance for payout" } }, 400, headers),
          rateLimit: rateMeta,
        };
      }
      ctx.state.stripeBalanceCents -= amount;
      const id = ctx.registry.nextId(ctx.state, "po");
      const payout: Record<string, unknown> = {
        id,
        object: "payout",
        amount,
        currency: strField(body, "currency", "usd").toLowerCase(),
        destination: strField(body, "destination", "ba_mock"),
        description: strField(body, "description", ""),
        status: "paid",
        created,
      };
      st.payouts.set(id, payout);
      recordIdempotent(200, payout);
      const hooks = await emitStripeEvent(ctx, "payout.paid", payout);
      return {
        service: "stripe",
        response: jsonResponse(payout, 200, headers),
        responseSummary: { id, amount, status: "paid" },
        rateLimit: rateMeta,
        ...(hooks.length ? { webhookTriggered: hooks } : {}),
      };
    }
  }

  if (subPath === "/treasury/financial_accounts") {
    if (req.method === "GET") {
      const data = [...st.financialAccounts.values()].map((fa) => ({
        id: fa.id,
        object: fa.object,
        status: fa.status,
        supported_currencies: [fa.currency],
        balance: {
          cash: { [fa.currency]: fa.balanceCents },
          inbound_pending: { [fa.currency]: fa.pendingCents },
          outbound_pending: { [fa.currency]: 0 },
        },
        created: fa.created,
      }));
      return { service: "stripe", response: jsonResponse({ object: "list", data, has_more: false }, 200, headers), rateLimit: rateMeta };
    }
    if (req.method === "POST") {
      const id = ctx.registry.nextId(ctx.state, "fa");
      const balanceCents = Math.max(0, Math.round(numField(body, "initial_balance_cents", 0)));
      const currency = strField(body, "currency", "usd");
      const fa: StripeTreasuryAccountRecord = {
        id,
        object: "treasury.financial_account",
        currency,
        balanceCents,
        pendingCents: 0,
        status: "open",
        created,
      };
      st.financialAccounts.set(id, fa);
      const resp = {
        id: fa.id,
        object: fa.object,
        status: fa.status,
        balance: { cash: { [currency]: fa.balanceCents } },
        created,
      };
      recordIdempotent(200, resp);
      return { service: "stripe", response: jsonResponse(resp, 200, headers), responseSummary: { id, balanceCents }, rateLimit: rateMeta };
    }
  }

  // ---- Treasury Inbound Transfers (Top-Up) ----
  if (subPath === "/treasury/inbound_transfers" && req.method === "POST") {
    const faId = strField(body, "financial_account", "fa_default_ops");
    const amount = Math.round(numField(body, "amount", 0));
    const fa = st.financialAccounts.get(faId);
    if (!fa) {
      return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: `Financial account ${faId} not found` } }, 404, headers), rateLimit: rateMeta };
    }
    if (amount <= 0) {
      return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: "amount must be positive" } }, 400, headers), rateLimit: rateMeta };
    }
    fa.balanceCents += amount;
    const id = ctx.registry.nextId(ctx.state, "ibt");
    const resp = { id, object: "treasury.inbound_transfer", financial_account: faId, amount, currency: fa.currency, status: "succeeded", created };
    recordIdempotent(200, resp);
    const hooks = await emitStripeEvent(ctx, "treasury.inbound_transfer.succeeded", resp);
    return {
      service: "stripe",
      response: jsonResponse(resp, 200, headers),
      responseSummary: { id, amount, newBalanceCents: fa.balanceCents },
      rateLimit: rateMeta,
      ...(hooks.length ? { webhookTriggered: hooks } : {}),
    };
  }

  // ---- Treasury Outbound Payments (402 Balance Guard!) ----
  if (subPath === "/treasury/outbound_payments") {
    if (req.method === "GET") {
      return { service: "stripe", response: jsonResponse({ object: "list", data: [...st.outboundPayments.values()], has_more: false }, 200, headers), rateLimit: rateMeta };
    }
    if (req.method === "POST") {
      const faId = strField(body, "financial_account", "fa_default_ops");
      const amount = Math.round(numField(body, "amount", 0));
      const currency = strField(body, "currency", "usd");
      const destination = strField(body, "destination_payment_method", "pm_us_bank_mock");
      const description = strField(body, "description", "");
      const fa = st.financialAccounts.get(faId);
      if (!fa) {
        return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: `Financial account ${faId} not found` } }, 404, headers), rateLimit: rateMeta };
      }
      if (amount <= 0) {
        return { service: "stripe", response: jsonResponse({ error: { type: "invalid_request_error", message: "amount must be positive" } }, 400, headers), rateLimit: rateMeta };
      }
      // Strict 402 insufficient_funds balance invariant (balance never goes negative).
      if (amount > fa.balanceCents) {
        const errBody = {
          error: {
            type: "card_error",
            code: "insufficient_funds",
            message: `Insufficient Treasury balance: requested ${amount}c exceeds available ${fa.balanceCents}c`,
          },
        };
        return {
          service: "stripe",
          response: jsonResponse(errBody, 402, headers),
          requestSummary: { faId, amount },
          responseSummary: { code: "insufficient_funds", availableCents: fa.balanceCents },
          rateLimit: rateMeta,
        };
      }

      fa.balanceCents -= amount;
      const id = ctx.registry.nextId(ctx.state, "obp");
      const payment: StripeOutboundPaymentRecord = {
        id,
        object: "treasury.outbound_payment",
        financial_account: faId,
        amount,
        currency,
        destination_payment_method: destination,
        description,
        status: "posted",
        created,
      };
      st.outboundPayments.set(id, payment);
      const resp = payment as unknown as Record<string, unknown>;
      recordIdempotent(200, resp);
      const hooks = await emitStripeEvent(ctx, "treasury.outbound_payment.posted", resp);
      return {
        service: "stripe",
        response: jsonResponse(resp, 200, headers),
        responseSummary: { id, amount, remainingBalanceCents: fa.balanceCents },
        rateLimit: rateMeta,
        ...(hooks.length ? { webhookTriggered: hooks } : {}),
      };
    }
  }

  // ---- Balance ----
  if (subPath === "/balance" && req.method === "GET") {
    return {
      service: "stripe",
      response: jsonResponse(
        {
          object: "balance",
          available: [{ amount: ctx.state.stripeBalanceCents, currency: "usd" }],
          pending: [{ amount: 0, currency: "usd" }],
          livemode: false,
        },
        200,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  // ---- Connect Transfers & Reversals ----
  if (subPath === "/transfers") {
    if (req.method === "GET") {
      const transferGroupFilter = url.searchParams.get("transfer_group")?.trim() || "";
      const limitParam = Number(url.searchParams.get("limit") ?? "100") || 100;
      const limit = Math.max(1, Math.min(100, Math.floor(limitParam)));
      const allMatched = [...ctx.state.stripeTransfers.values()]
        .filter((t) => !transferGroupFilter || t.transfer_group === transferGroupFilter);
      const startingAfter = url.searchParams.get("starting_after")?.trim() || "";
      let startIndex = 0;
      if (startingAfter) {
        const cursorIndex = allMatched.findIndex((t) => t.id === startingAfter);
        if (cursorIndex < 0) {
          return {
            service: "stripe",
            response: jsonResponse(
              { error: { type: "invalid_request_error", code: "resource_missing", message: `No such transfer: '${startingAfter}'` } },
              400,
              headers,
            ),
            rateLimit: rateMeta,
          };
        }
        startIndex = cursorIndex + 1;
      }
      const page = allMatched.slice(startIndex, startIndex + limit);
      const list = page.map((t) => ({
        ...t,
        reversals: { object: "list", data: t.reversals },
      }));
      return {
        service: "stripe",
        response: jsonResponse({ object: "list", data: list, has_more: startIndex + list.length < allMatched.length }, 200, headers),
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST") {
      const amount = Math.round(numField(body, "amount", 0));
      if (!Number.isFinite(amount) || amount <= 0) {
        return {
          service: "stripe",
          response: jsonResponse(
            { error: { type: "invalid_request_error", code: "parameter_invalid_integer", message: "Transfer amount must be positive" } },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      if (amount > ctx.state.stripeBalanceCents) {
        return {
          service: "stripe",
          response: jsonResponse(
            { error: { type: "invalid_request_error", code: "balance_insufficient", message: "Insufficient funds in balance for transfer" } },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      const id = ctx.registry.nextId(ctx.state, "tr");
      const currency = strField(body, "currency", "usd").toLowerCase();
      const destination = strField(body, "destination", "acct_mock");
      const description = strField(body, "description") || undefined;
      const transferGroup = strField(body, "transfer_group") || undefined;
      const metadata: Record<string, string> = {};
      if (body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)) {
        for (const [k, v] of Object.entries(body.metadata as Record<string, unknown>)) {
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            metadata[k] = String(v);
          }
        }
      }
      for (const [k, v] of Object.entries(body)) {
        const metaMatch = /^metadata\[([^\]]+)\]$/.exec(k);
        if (metaMatch?.[1] && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
          metadata[metaMatch[1]] = String(v);
        }
      }
      const transfer: StripeTransferRecord = {
        id,
        object: "transfer",
        amount,
        amount_reversed: 0,
        currency,
        destination,
        reversed: false,
        ...(description ? { description } : {}),
        ...(transferGroup ? { transfer_group: transferGroup } : {}),
        metadata,
        created,
        reversals: [],
      };
      ctx.state.stripeTransfers.set(id, transfer);
      st.transfers.set(id, transfer);
      ctx.state.stripeBalanceCents -= amount;
      const resp: Record<string, unknown> = {
        id: transfer.id,
        object: transfer.object,
        amount: transfer.amount,
        amount_reversed: transfer.amount_reversed,
        currency: transfer.currency,
        destination: transfer.destination,
        reversed: transfer.reversed,
        ...(transfer.description ? { description: transfer.description } : {}),
        ...(transfer.transfer_group ? { transfer_group: transfer.transfer_group } : {}),
        metadata: transfer.metadata,
        created: transfer.created,
        reversals: { object: "list", data: transfer.reversals },
      };
      ctx.state.opsRecords.set(id, {
        id,
        provider: "stripe_connect",
        kind: "transfer",
        idempotencyKey,
        payload: resp,
        createdAtMs: nowMs,
      });
      recordIdempotent(200, resp);

      const triggered = await emitStripeEvent(ctx, "transfer.created", resp);

      return {
        service: "stripe",
        response: jsonResponse(resp, 200, headers),
        responseSummary: { id, amount },
        rateLimit: rateMeta,
        ...(triggered.length ? { webhookTriggered: triggered } : {}),
      };
    }
  }

  const transferGetMatch = /^\/transfers\/([^/]+)$/.exec(subPath);
  if (transferGetMatch && req.method === "GET") {
    const id = decodeURIComponent(transferGetMatch[1]!);
    const transfer = st.transfers.get(id) ?? ctx.state.stripeTransfers.get(id);
    if (!transfer) {
      return {
        service: "stripe",
        response: jsonResponse(
          { error: { type: "invalid_request_error", code: "resource_missing", message: `No such transfer: '${id}'` } },
          404,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    return {
      service: "stripe",
      response: jsonResponse(
        {
          ...transfer,
          reversals: { object: "list", data: transfer.reversals },
        },
        200,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  const transferRevMatch = /^\/transfers\/([^/]+)\/reversals$/.exec(subPath);
  if (transferRevMatch && req.method === "POST") {
    const id = decodeURIComponent(transferRevMatch[1]!);
    const transfer = st.transfers.get(id) ?? ctx.state.stripeTransfers.get(id);
    if (!transfer) {
      return {
        service: "stripe",
        response: jsonResponse(
          { error: { type: "invalid_request_error", code: "resource_missing", message: `No such transfer: '${id}'` } },
          404,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    const remaining = Math.max(0, transfer.amount - transfer.amount_reversed);
    const requested = numField(body, "amount", remaining);
    const revAmount = Math.max(0, Math.min(remaining, Math.round(requested)));
    const rev: StripeTransferReversalRecord = {
      id: ctx.registry.nextId(ctx.state, "trr"),
      object: "transfer_reversal",
      amount: revAmount,
      currency: transfer.currency,
      transfer: transfer.id,
      created,
    };
    transfer.reversals.push(rev);
    transfer.amount_reversed += revAmount;
    transfer.reversed = transfer.amount_reversed >= transfer.amount;
    ctx.state.stripeTransfers.set(transfer.id, transfer);
    st.transfers.set(transfer.id, transfer);
    ctx.state.stripeBalanceCents += revAmount;
    const revObj = rev as unknown as Record<string, unknown>;
    recordIdempotent(200, revObj);

    const triggered = await emitStripeEvent(ctx, "transfer.reversed", transfer as unknown as Record<string, unknown>);

    return {
      service: "stripe",
      response: jsonResponse(rev, 200, headers),
      responseSummary: { id: rev.id, transfer: transfer.id, amount: revAmount },
      rateLimit: rateMeta,
      ...(triggered.length ? { webhookTriggered: triggered } : {}),
    };
  }

  // ---- Dynamic Webhook Endpoint Registration ----
  if (subPath === "/webhook_endpoints" && req.method === "POST") {
    const targetUrl = strField(body, "url");
    if (!targetUrl) {
      return { service: "stripe", response: jsonResponse({ error: { message: "url is required" } }, 400, headers), rateLimit: rateMeta };
    }
    const secret = strField(body, "secret", "whsec_mock_stripe_secret");
    const events = Array.isArray(body.enabled_events) ? body.enabled_events.map(String) : ["*"];
    const target = registerStripeWebhook(ctx.state, { url: targetUrl, secret, events });
    return {
      service: "stripe",
      response: jsonResponse({ id: target.id, object: "webhook_endpoint", url: target.url, secret: target.secret, enabled_events: target.enabled_events, status: "enabled" }, 200, headers),
      rateLimit: rateMeta,
    };
  }

  return {
    service: "stripe",
    response: jsonResponse({ error: { type: "invalid_request_error", message: `Unhandled Stripe route ${req.method} ${subPath}` } }, 404, headers),
    rateLimit: rateMeta,
  };
}
