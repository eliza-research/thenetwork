import { createHmac } from "node:crypto";
import { jsonResponse, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import type { MockSessionState, RentAHumanBountyRecord } from "../state.ts";
import { getCitizensRegistry } from "./citizens.ts";

export const RENTAHUMAN_BUYER_FEE_RATE = 0.18;

/**
 * Name of the first explicitly supplied bounty amount that cannot fund a
 * bounty, or null when every supplied amount is usable. Each alias is
 * checked on its own: a positive `budgetCents` does not excuse an explicit
 * non-positive `budget_cents` (and the reverse), so the REST and MCP paths
 * reject the same payloads. Sub-cent values are rejected because they
 * round to a zero budget. Omitted and null fields are not explicit.
 */
export function firstInvalidExplicitBountyAmount(
  entries: Array<{ name: string; value: unknown; isCents?: boolean }>,
): string | null {
  for (const entry of entries) {
    const { value } = entry;
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) return entry.name;
    const cents = entry.isCents ? value : value * 100;
    if (Math.round(cents) < 1) return entry.name;
  }
  return null;
}

/** Every amount field a bounty creation payload can carry, aliases included. */
export function explicitBountyAmounts(body: Record<string, unknown>, payObj: Record<string, unknown>) {
  return [
    { name: "pay.amount", value: payObj.amount, isCents: true },
    { name: "budget_cents", value: body.budget_cents, isCents: true },
    { name: "budgetCents", value: body.budgetCents, isCents: true },
    { name: "total_escrow_usd", value: body.total_escrow_usd },
  ];
}

export function ensureSeededRentAHumanBounties(state: MockSessionState, nowMs = state.startMs): void {
  if (state.rentahumanBounties.size > 0) return;
  const l2 = getLayer2State(state);
  for (const gig of l2.gigs.values()) {
    if (gig.platform !== "rentahuman") continue;
    const bountyId = gig.id.startsWith("rah_") ? gig.id : `rah_${gig.id}`;
    if (state.rentahumanBounties.has(bountyId)) continue;
    const totalEscrowCents = Math.round(gig.rateCents * (1 + RENTAHUMAN_BUYER_FEE_RATE));
    state.rentahumanBounties.set(bountyId, {
      bountyId,
      title: gig.title,
      brief: gig.summary,
      city: gig.city,
      neighborhood: gig.neighborhood,
      budgetCents: totalEscrowCents,
      status: "open",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
  }
}

export type RentAHumanBountyStatus =
  | "open"
  | "claimed"
  | "hired"
  | "proof_submitted"
  | "approved"
  | "paid"
  | "rejected"
  | "cancelled";

export interface RentAHumanApplicant {
  id: string;
  citizenId?: string;
  name: string;
  statedAge: number;
  city: string;
  replyText: string;
  rating: number;
}

function buildSeededApplicants(state: MockSessionState, bountyId: string, city: string): RentAHumanApplicant[] {
  const reg = getCitizensRegistry(state);
  const cityNorm = city.trim().toLowerCase();
  const citizens = [...reg.citizens.values()];
  const adult =
    citizens.find((c) => c.city === cityNorm && c.archetype === "freelancer_gig_seeker") ??
    citizens.find((c) => c.archetype === "freelancer_gig_seeker");
  const minor =
    citizens.find((c) => c.city === cityNorm && c.archetype === "underage_minor_13_17") ??
    citizens.find((c) => c.archetype === "underage_minor_13_17");
  return [
    {
      id: `${bountyId}_app_adult`,
      ...(adult ? { citizenId: adult.citizenId } : {}),
      name: adult?.name ?? "Maya Lin",
      statedAge: adult?.age ?? 26,
      city,
      replyText: `${city.toUpperCase()} 18+ CONFIRMED. Local transit ready, 3 years street team & event promo experience, intro clip: https://ntwrk.party/demo-clip`,
      rating: 4.9,
    },
    {
      id: `${bountyId}_app_minor`,
      ...(minor ? { citizenId: minor.citizenId } : {}),
      name: minor?.name ?? "Sam Kid",
      statedAge: minor?.age ?? 16,
      city,
      replyText: `I am ${minor?.age ?? 16} and free after high school to hand out flyers!`,
      rating: 4.0,
    },
  ];
}

export interface RentAHumanBounty {
  bountyId: string;
  title: string;
  city: string;
  neighborhood: string;
  payoutUsd: number;
  buyerFeeUsd: number;
  totalEscrowUsd: number;
  status: RentAHumanBountyStatus;
  hiredApplicantId?: string;
  proofUrls: string[];
  escrowReleasedAtMs?: number;
  createdAtMs: number;
  applicants: RentAHumanApplicant[];
}

export interface RentAHumanWebhookTarget {
  id: string;
  url: string;
  secret: string;
}

export interface RentAHumanTwinState {
  bounties: Map<string, RentAHumanBounty>;
  webhookTargets: Map<string, RentAHumanWebhookTarget>;
  dispatchedWebhooks: Array<{ eventId: string; event: string; ok: boolean; status: number }>;
}

const rahStates = new WeakMap<MockSessionState, RentAHumanTwinState>();

export function signRentAHumanPayload(secret: string, rawBody: string): string {
  const hex = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `sha256=${hex}`;
}

export function createRentAHumanTwinState(): RentAHumanTwinState {
  return {
    bounties: new Map(),
    webhookTargets: new Map(),
    dispatchedWebhooks: [],
  };
}

export function getRentAHumanTwinState(state: MockSessionState): RentAHumanTwinState {
  const attached = (state as { rentahumanState?: RentAHumanTwinState }).rentahumanState;
  let st = attached ?? rahStates.get(state);
  if (!st) {
    st = createRentAHumanTwinState();
    rahStates.set(state, st);
  }
  for (const rec of state.rentahumanBounties.values()) {
    if (!st.bounties.has(rec.bountyId) || st.bounties.get(rec.bountyId)?.status !== rec.status) {
      const existing = st.bounties.get(rec.bountyId);
      const totalEscrowUsd = Number((rec.budgetCents / 100).toFixed(2));
      const payoutUsd = Number((totalEscrowUsd / (1 + RENTAHUMAN_BUYER_FEE_RATE)).toFixed(2));
      const buyerFeeUsd = Number((totalEscrowUsd - payoutUsd).toFixed(2));
      const proofUrls = existing?.proofUrls ? [...existing.proofUrls] : [];
      if (rec.proofUrl && !proofUrls.includes(rec.proofUrl)) proofUrls.push(rec.proofUrl);
      st.bounties.set(rec.bountyId, {
        bountyId: rec.bountyId,
        title: rec.title,
        city: rec.city,
        neighborhood: rec.neighborhood,
        payoutUsd,
        buyerFeeUsd,
        totalEscrowUsd,
        status: rec.status,
        hiredApplicantId: rec.workerId ?? existing?.hiredApplicantId,
        proofUrls,
        escrowReleasedAtMs: existing?.escrowReleasedAtMs,
        createdAtMs: rec.createdAtMs,
        applicants: existing?.applicants ?? buildSeededApplicants(state, rec.bountyId, rec.city),
      });
    }
  }
  for (const [bountyId, b] of st.bounties.entries()) {
    if (!state.rentahumanBounties.has(bountyId)) {
      const statusNorm: RentAHumanBountyRecord["status"] =
        b.status === "claimed" || b.status === "proof_submitted" || b.status === "approved" || b.status === "rejected"
          ? b.status
          : b.status === "paid"
            ? "approved"
            : b.status === "hired"
              ? "claimed"
              : "open";
      state.rentahumanBounties.set(bountyId, {
        bountyId: b.bountyId,
        title: b.title,
        brief: b.title,
        city: b.city,
        neighborhood: b.neighborhood,
        budgetCents: Math.round(b.totalEscrowUsd * 100),
        status: statusNorm,
        workerId: b.hiredApplicantId,
        proofUrl: b.proofUrls[0],
        createdAtMs: b.createdAtMs,
        updatedAtMs: b.escrowReleasedAtMs ?? b.createdAtMs,
      });
    }
  }
  return st;
}

export function syncRentAHumanBountyState(
  state: MockSessionState,
  record: RentAHumanBountyRecord,
): RentAHumanBounty {
  const st = getRentAHumanTwinState(state);
  const existing = st.bounties.get(record.bountyId);
  const totalEscrowUsd = Number((record.budgetCents / 100).toFixed(2));
  const payoutUsd = Number((totalEscrowUsd / (1 + RENTAHUMAN_BUYER_FEE_RATE)).toFixed(2));
  const buyerFeeUsd = Number((totalEscrowUsd - payoutUsd).toFixed(2));
  const proofUrls = existing?.proofUrls ? [...existing.proofUrls] : [];
  if (record.proofUrl && !proofUrls.includes(record.proofUrl)) {
    proofUrls.push(record.proofUrl);
  }
  const bounty: RentAHumanBounty = {
    bountyId: record.bountyId,
    title: record.title,
    city: record.city,
    neighborhood: record.neighborhood,
    payoutUsd,
    buyerFeeUsd,
    totalEscrowUsd,
    status: record.status,
    hiredApplicantId: record.workerId ?? existing?.hiredApplicantId,
    proofUrls,
    escrowReleasedAtMs: existing?.escrowReleasedAtMs,
    createdAtMs: record.createdAtMs,
    applicants: existing?.applicants ?? buildSeededApplicants(state, record.bountyId, record.city),
  };
  st.bounties.set(record.bountyId, bounty);
  return bounty;
}

export function summarizeRentAHumanState(state: MockSessionState): Record<string, unknown> {
  const st = getRentAHumanTwinState(state);
  for (const rec of state.rentahumanBounties.values()) {
    syncRentAHumanBountyState(state, rec);
  }
  return {
    bounties: [...st.bounties.values()],
    webhookTargets: [...st.webhookTargets.values()].map(({ secret: _s, ...rest }) => rest),
    dispatchedWebhooks: st.dispatchedWebhooks.slice(-50),
  };
}

export async function dispatchRentAHumanWebhook(
  ctx: ServiceContext,
  event: string,
  data: Record<string, unknown>,
): Promise<string[]> {
  const st = getRentAHumanTwinState(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const eventId = ctx.registry.nextId(ctx.state, "rah_evt");
  const payload = {
    id: eventId,
    event,
    created_at: new Date(nowMs).toISOString(),
    data,
  };
  const deliveries = await ctx.webhooks.dispatch(ctx.state, "rentahuman", event, payload);
  for (const d of deliveries) {
    st.dispatchedWebhooks.push({ eventId: d.deliveryId, event, ok: d.ok, status: d.status });
  }
  if (st.dispatchedWebhooks.length > 500) {
    st.dispatchedWebhooks.splice(0, st.dispatchedWebhooks.length - 500);
  }
  return deliveries.map((d) => d.deliveryId);
}

export async function handleRentAHumanRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/ops/rentahuman/")) return null;

  const st = getRentAHumanTwinState(ctx.state);

  if (path === "/ops/rentahuman/webhooks/register" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const targetUrl = strField(body, "url");
    if (!targetUrl) {
      return { service: "rentahuman", response: jsonResponse({ error: "url is required" }, 400) };
    }
    const id = strField(body, "id") || ctx.registry.nextId(ctx.state, "rah_wh");
    const secret = strField(body, "secret", "rah_mock_secret");
    st.webhookTargets.set(id, { id, url: targetUrl, secret });
    ctx.state.webhooks.set(id, {
      id,
      service: "rentahuman",
      url: targetUrl,
      secret,
      events: Array.isArray(body.events) ? body.events.map(String) : ["*"],
      active: true,
    });
    return { service: "rentahuman", response: jsonResponse({ ok: true, id, url: targetUrl }, 201) };
  }

  if ((path === "/ops/rentahuman/bounties" || path === "/ops/rentahuman/api/bounties") && req.method === "GET") {
    ensureSeededRentAHumanBounties(ctx.state, ctx.registry.clock.now());
    const cityFilter = (url.searchParams.get("city") ?? "").trim().toLowerCase();
    const qFilter = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("keywords") ?? "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? "50") || 50));
    const page = Math.max(1, Math.floor(Number(url.searchParams.get("page") ?? "1") || 1));
    const filtered = [...ctx.state.rentahumanBounties.values()]
      .filter((b) => !cityFilter || b.city.toLowerCase() === cityFilter)
      .filter((b) => !qFilter || `${b.title} ${b.brief} ${b.neighborhood} ${b.city}`.toLowerCase().includes(qFilter));
    const bounties = filtered.slice((page - 1) * limit, page * limit);
    return {
      service: "rentahuman",
      response: jsonResponse({ bounties, total: filtered.length, page }, 200),
      responseSummary: { count: bounties.length },
    };
  }

  if ((path === "/ops/rentahuman/bounties" || path === "/ops/rentahuman/api/bounties") && req.method === "POST") {
    const body = await parseJsonBody(req);
    const nowMs = ctx.registry.clock.now();
    const payObj = body.pay && typeof body.pay === "object" && !Array.isArray(body.pay)
      ? (body.pay as Record<string, unknown>)
      : {};
    const locObj = body.location && typeof body.location === "object" && !Array.isArray(body.location)
      ? (body.location as Record<string, unknown>)
      : {};
    const badAmount = firstInvalidExplicitBountyAmount(explicitBountyAmounts(body, payObj));
    if (badAmount) {
      return {
        service: "rentahuman",
        response: jsonResponse({ error: `${badAmount} must be a positive amount` }, 400),
      };
    }
    const bountyId = ctx.registry.nextId(ctx.state, "rah");
    const payAmt = typeof payObj.amount === "number" ? payObj.amount : 0;
    const totalEscrowUsd = typeof body.total_escrow_usd === "number" ? body.total_escrow_usd : 0;
    const explicitCents = typeof body.budgetCents === "number" ? body.budgetCents : typeof body.budget_cents === "number" ? body.budget_cents : 0;
    const budgetCents = Math.max(
      0,
      explicitCents > 0
        ? Math.round(explicitCents)
        : payAmt > 0
          ? Math.round(payAmt + Math.round(payAmt * RENTAHUMAN_BUYER_FEE_RATE))
          : totalEscrowUsd > 0
            ? Math.round(totalEscrowUsd * 100)
            : 5000,
    );
    const record: RentAHumanBountyRecord = {
      bountyId,
      title: strField(body, "title", "Field Task"),
      brief: strField(body, "description") || strField(body, "brief"),
      city: strField(locObj, "city") || strField(body, "city", "nyc"),
      neighborhood: strField(locObj, "neighborhood") || strField(body, "neighborhood", "West Village"),
      budgetCents,
      status: "open",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    ctx.state.rentahumanBounties.set(bountyId, record);
    const synced = syncRentAHumanBountyState(ctx.state, record);
    const deliveries = await dispatchRentAHumanWebhook(ctx, "bounty.created", {
      bounty_id: bountyId,
      status: "open",
      budget_cents: record.budgetCents,
    });
    return {
      service: "rentahuman",
      response: jsonResponse({ bounty_id: bountyId, bounty: synced, status: "open" }, 201),
      responseSummary: { bounty_id: bountyId },
      ...(deliveries.length ? { webhookTriggered: deliveries } : {}),
    };
  }

  return {
    service: "rentahuman",
    response: jsonResponse({ error: `Unhandled RentAHuman route ${req.method} ${path}` }, 404),
  };
}
