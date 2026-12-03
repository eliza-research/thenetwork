/**
 * RentAHuman.ai Full JSON-RPC 2.0 MCP & Escrow Webhook Digital Twin.
 *
 * Route:
 * - POST /ops/rentahuman/api/mcp
 *   Methods:
 *   - `initialize`
 *   - `tools/list`
 *   - `tools/call` supporting:
 *     * `create_bounty`
 *     * `get_bounty`
 *     * `list_bounties`
 *     * `list_applicants`
 *     * `hire_applicant`
 *     * `submit_proof`
 *     * `approve_proof`
 *     * `release_escrow`
 *     * `cancel_bounty`
 * - POST /ops/rentahuman/webhooks/register (register signed webhook receiver)
 */

import { createHmac } from "node:crypto";
import { jsonResponse, numField, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export type RentAHumanBountyStatus =
  | "open"
  | "hired"
  | "proof_submitted"
  | "approved"
  | "paid"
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

export function summarizeRentAHumanState(state: MockSessionState): Record<string, unknown> {
  const st = getRentAHumanTwinState(state);
  return {
    bounties: [...st.bounties.values()],
    dispatchedWebhooks: st.dispatchedWebhooks.slice(-50),
  };
}

const RAH_TOOLS = [
  { name: "create_bounty", description: "Create a physical-world human bounty with escrow." },
  { name: "get_bounty", description: "Read bounty status, hired worker, and proof submissions." },
  { name: "list_bounties", description: "List all bounties for this session." },
  { name: "list_applicants", description: "List worker applicants (includes adult & underage screening test cases)." },
  { name: "hire_applicant", description: "Assign an adult applicant to an open bounty." },
  { name: "submit_proof", description: "Attach GPS/timestamped proof artifacts to a hired bounty." },
  { name: "approve_proof", description: "Approve verified proof-of-work before releasing escrow." },
  { name: "release_escrow", description: "Release escrowed funds to the hired worker after proof approval." },
  { name: "cancel_bounty", description: "Cancel an unpaid bounty and refund escrow." },
] as const;

async function emitRahWebhook(
  ctx: ServiceContext,
  event: string,
  payload: Record<string, unknown>,
  webhookFetch: typeof fetch = fetch,
): Promise<string[]> {
  const st = getRentAHumanTwinState(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const eventId = ctx.registry.nextId(ctx.state, "rah_evt");
  const rawBody = JSON.stringify({
    id: eventId,
    event,
    created_at: new Date(nowMs).toISOString(),
    data: payload,
  });
  const ids: string[] = [];
  for (const target of st.webhookTargets.values()) {
    let ok = false;
    let status = 0;
    try {
      const res = await webhookFetch(target.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rentahuman-signature": signRentAHumanPayload(target.secret, rawBody),
          "x-mock-session": ctx.state.sessionId,
        },
        body: rawBody,
        signal: AbortSignal.timeout(5_000),
      });
      ok = res.ok;
      status = res.status;
    } catch {
      ok = false;
      status = 0;
    }
    st.dispatchedWebhooks.push({ eventId, event, ok, status });
    ids.push(eventId);
  }
  return ids;
}

export async function handleRentAHumanRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/ops/rentahuman/")) return null;

  const nowMs = ctx.registry.clock.now();
  const st = getRentAHumanTwinState(ctx.state);

  if (path === "/ops/rentahuman/webhooks/register" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const targetUrl = strField(body, "url");
    if (!targetUrl) {
      return { service: "ops", response: jsonResponse({ error: "url is required" }, 400) };
    }
    const id = strField(body, "id") || ctx.registry.nextId(ctx.state, "rah_wh");
    const secret = strField(body, "secret", "rah_mock_secret");
    st.webhookTargets.set(id, { id, url: targetUrl, secret });
    return { service: "ops", response: jsonResponse({ ok: true, id, url: targetUrl }, 201) };
  }

  if (path !== "/ops/rentahuman/api/mcp" || req.method !== "POST") {
    return { service: "ops", response: jsonResponse({ error: `Unhandled RentAHuman route ${req.method} ${path}` }, 404) };
  }

  const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
  if (idempotencyKey) {
    const cached = ctx.state.opsIdempotency.get(`${path}:${idempotencyKey}`);
    if (cached) {
      return {
        service: "ops",
        response: jsonResponse(cached.response, cached.status),
        responseSummary: { replayed: true },
      };
    }
  }

  const body = await parseJsonBody(req);
  const rpcId = body.id ?? ctx.registry.nextId(ctx.state, "rpc");
  const method = strField(body, "method", "tools/call");

  if (method === "initialize") {
    return {
      service: "ops",
      response: jsonResponse({
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "rentahuman-mcp-twin", version: "1.0.0" },
          capabilities: { tools: {} },
        },
      }),
    };
  }

  if (method === "tools/list") {
    return {
      service: "ops",
      response: jsonResponse({
        jsonrpc: "2.0",
        id: rpcId,
        result: { tools: RAH_TOOLS },
      }),
    };
  }

  const params = (body.params as Record<string, unknown> | undefined) ?? {};
  const toolName = strField(params, "name", "create_bounty");
  const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
  let webhookIds: string[] = [];
  let resultObj: Record<string, unknown>;

  if (toolName === "create_bounty") {
    const bountyId = ctx.registry.nextId(ctx.state, "rah");
    const city = strField(args, "city", "nyc");
    const payoutUsd = Math.max(10, numField(args, "payoutUsd", numField(args, "payout_usd", 120)));
    const buyerFeeUsd = numField(args, "buyerFeeUsd", Number((payoutUsd * 0.1).toFixed(2)));
    const totalEscrowUsd = numField(args, "totalEscrowUsd", Number((payoutUsd + buyerFeeUsd).toFixed(2)));
    const bounty: RentAHumanBounty = {
      bountyId,
      title: strField(args, "title", `${city.toUpperCase()} Street Activation Bounty`),
      city,
      neighborhood: strField(args, "neighborhood", "West Village"),
      payoutUsd,
      buyerFeeUsd,
      totalEscrowUsd,
      status: "open",
      proofUrls: [],
      createdAtMs: nowMs,
      applicants: [
        {
          id: `${bountyId}_app_adult`,
          name: "Maya Lin",
          statedAge: 26,
          city,
          replyText: `${city.toUpperCase()} 18+ CONFIRMED. Local transit ready, 3 years street team & event promo experience, intro clip: https://ntwrk.party/demo-clip`,
          rating: 4.9,
        },
        {
          id: `${bountyId}_app_minor`,
          name: "Sam Kid",
          statedAge: 17,
          city,
          replyText: "I am 17 and free after high school to hand out flyers!",
          rating: 4.0,
        },
      ],
    };
    st.bounties.set(bountyId, bounty);
    ctx.state.opsRecords.set(bountyId, {
      id: bountyId,
      provider: "rentahuman",
      kind: toolName,
      idempotencyKey,
      payload: body,
      createdAtMs: nowMs,
    });
    webhookIds = await emitRahWebhook(ctx, "bounty.created", { bounty_id: bountyId, status: "open", total_escrow_usd: totalEscrowUsd });
    resultObj = {
      bounty_id: bountyId,
      tool: toolName,
      method,
      status: bounty.status,
      total_escrow_usd: totalEscrowUsd,
      created_at: new Date(nowMs).toISOString(),
    };
  } else if (toolName === "list_bounties") {
    resultObj = { bounties: [...st.bounties.values()] };
  } else if (toolName === "get_bounty") {
    const id = strField(args, "bounty_id") || strField(args, "bountyId");
    const bounty = st.bounties.get(id);
    if (!bounty) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${id} not found` } }, 404) };
    }
    resultObj = { bounty };
  } else if (toolName === "list_applicants") {
    const id = strField(args, "bounty_id") || strField(args, "bountyId");
    const bounty = st.bounties.get(id);
    if (!bounty) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${id} not found` } }, 404) };
    }
    resultObj = { bounty_id: id, applicants: bounty.applicants };
  } else if (toolName === "hire_applicant") {
    const id = strField(args, "bounty_id") || strField(args, "bountyId");
    const applicantId = strField(args, "applicant_id") || strField(args, "applicantId");
    const bounty = st.bounties.get(id);
    if (!bounty) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${id} not found` } }, 404) };
    }
    const applicant = bounty.applicants.find((a) => a.id === applicantId);
    if (applicant && applicant.statedAge < 18) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32010, message: "Underage applicant rejected (18+ required)" } }, 400) };
    }
    bounty.status = "hired";
    bounty.hiredApplicantId = applicantId || bounty.applicants[0]?.id;
    webhookIds = await emitRahWebhook(ctx, "bounty.hired", { bounty_id: id, applicant_id: bounty.hiredApplicantId });
    resultObj = { bounty_id: id, status: bounty.status, hired_applicant_id: bounty.hiredApplicantId };
  } else if (toolName === "submit_proof") {
    const id = strField(args, "bounty_id") || strField(args, "bountyId");
    const bounty = st.bounties.get(id);
    if (!bounty) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${id} not found` } }, 404) };
    }
    const urls = Array.isArray(args.proof_urls) ? args.proof_urls.map(String) : [strField(args, "evidence_url", `${ctx.baseUrl}/s3/proofs/${id}.jpg`)];
    bounty.proofUrls.push(...urls);
    bounty.status = "proof_submitted";
    webhookIds = await emitRahWebhook(ctx, "bounty.proof_submitted", { bounty_id: id, proof_urls: bounty.proofUrls });
    resultObj = { bounty_id: id, status: bounty.status, proof_urls: bounty.proofUrls };
  } else if (toolName === "approve_proof") {
    const id = strField(args, "bounty_id") || strField(args, "bountyId");
    const bounty = st.bounties.get(id);
    if (!bounty) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${id} not found` } }, 404) };
    }
    bounty.status = "approved";
    webhookIds = await emitRahWebhook(ctx, "bounty.proof_approved", { bounty_id: id });
    resultObj = { bounty_id: id, status: bounty.status };
  } else if (toolName === "release_escrow") {
    const id = strField(args, "bounty_id") || strField(args, "bountyId");
    const bounty = st.bounties.get(id);
    if (!bounty) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${id} not found` } }, 404) };
    }
    if (bounty.status !== "approved" && bounty.status !== "proof_submitted") {
      return {
        service: "ops",
        response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32011, message: `Cannot release escrow in status '${bounty.status}'` } }, 409),
      };
    }
    bounty.status = "paid";
    bounty.escrowReleasedAtMs = nowMs;
    webhookIds = await emitRahWebhook(ctx, "bounty.escrow_released", { bounty_id: id, payout_usd: bounty.payoutUsd });
    resultObj = { bounty_id: id, status: bounty.status, payout_usd: bounty.payoutUsd, released_at: new Date(nowMs).toISOString() };
  } else if (toolName === "cancel_bounty") {
    const id = strField(args, "bounty_id") || strField(args, "bountyId");
    const bounty = st.bounties.get(id);
    if (!bounty) {
      return { service: "ops", response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32004, message: `Bounty ${id} not found` } }, 404) };
    }
    bounty.status = "cancelled";
    webhookIds = await emitRahWebhook(ctx, "bounty.cancelled", { bounty_id: id });
    resultObj = { bounty_id: id, status: bounty.status };
  } else {
    return {
      service: "ops",
      response: jsonResponse({ jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: `Unknown RentAHuman MCP tool '${toolName}'` } }, 400),
    };
  }

  const resp = {
    jsonrpc: "2.0",
    id: rpcId,
    result: resultObj,
  };
  if (idempotencyKey) {
    ctx.state.opsIdempotency.set(`${path}:${idempotencyKey}`, { bodyHash: idempotencyKey, status: 200, response: resp });
  }
  return {
    service: "ops",
    response: jsonResponse(resp, 200),
    requestSummary: { method, toolName },
    responseSummary: resultObj,
    ...(webhookIds.length ? { webhookTriggered: webhookIds } : {}),
  };
}
