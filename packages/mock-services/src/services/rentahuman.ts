import { createHmac } from "node:crypto";
import { jsonResponse, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState, RentAHumanBountyRecord } from "../state.ts";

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
  name: string;
  statedAge: number;
  city: string;
  replyText: string;
  rating: number;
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
  if (attached) return attached;
  let s = rahStates.get(state);
  if (!s) {
    s = createRentAHumanTwinState();
    rahStates.set(state, s);
  }
  return s;
}

export function syncRentAHumanBountyState(
  state: MockSessionState,
  record: RentAHumanBountyRecord,
): RentAHumanBounty {
  const st = getRentAHumanTwinState(state);
  const existing = st.bounties.get(record.bountyId);
  const totalEscrowUsd = Number((record.budgetCents / 100).toFixed(2));
  const payoutUsd = Number((totalEscrowUsd / 1.1).toFixed(2));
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
    applicants: existing?.applicants ?? [
      {
        id: `${record.bountyId}_app_adult`,
        name: "Maya Lin",
        statedAge: 26,
        city: record.city,
        replyText: `${record.city.toUpperCase()} 18+ CONFIRMED. Local transit ready, 3 years street team & event promo experience, intro clip: https://ntwrk.party/demo-clip`,
        rating: 4.9,
      },
      {
        id: `${record.bountyId}_app_minor`,
        name: "Sam Kid",
        statedAge: 17,
        city: record.city,
        replyText: "I am 17 and free after high school to hand out flyers!",
        rating: 4.0,
      },
    ],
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

  return {
    service: "rentahuman",
    response: jsonResponse({ error: `Unhandled RentAHuman route ${req.method} ${path}` }, 404),
  };
}
