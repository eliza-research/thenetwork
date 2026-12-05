/**
 * Stateful Webhooks, Heartbeats & Telemetry Sink Twin.
 *
 * Captures outbound ops alerts (`ALERT_WEBHOOK_URL`), ops/backup heartbeats
 * (`OPS_HEARTBEAT_URL`, `BACKUP_HEARTBEAT_URL`), marketing attribution webhooks
 * (`MARKETING_ATTRIBUTION_URL`), and Cloudflare edge router telemetry (`TELEMETRY_SINK_URL`).
 */
import { jsonResponse, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export interface RecordedSinkEvent {
  kind: "alert" | "ops_heartbeat" | "backup_heartbeat" | "marketing_attribution" | "telemetry";
  method: string;
  path: string;
  receivedAtMs: number;
  bodyText: string;
  bodyJson: unknown;
}

export interface WebhooksSinkTwinState {
  events: RecordedSinkEvent[];
  backupHeartbeatStatus: number;
}

const sinkStates = new WeakMap<MockSessionState, WebhooksSinkTwinState>();

export function getWebhooksSinkTwinState(state: MockSessionState): WebhooksSinkTwinState {
  let st = sinkStates.get(state);
  if (!st) {
    st = { events: [], backupHeartbeatStatus: 204 };
    sinkStates.set(state, st);
  }
  return st;
}

export function summarizeWebhooksSinkState(state: MockSessionState): Record<string, unknown> {
  const st = getWebhooksSinkTwinState(state);
  const byKind: Record<string, number> = {};
  for (const e of st.events) {
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  }
  return {
    total: st.events.length,
    byKind,
    backupHeartbeatStatus: st.backupHeartbeatStatus,
    recent: st.events.slice(-50),
  };
}

function tryParseJson(raw: string): unknown {
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function handleWebhooksSinkRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();
  const st = getWebhooksSinkTwinState(ctx.state);

  const pushEvent = (kind: RecordedSinkEvent["kind"], bodyText: string) => {
    st.events.push({
      kind,
      method: req.method,
      path,
      receivedAtMs: nowMs,
      bodyText: bodyText.slice(0, 8192),
      bodyJson: tryParseJson(bodyText),
    });
    if (st.events.length > 500) {
      st.events.splice(0, st.events.length - 500);
    }
  };

  if (path === "/ops/alert" && req.method === "POST") {
    const raw = await req.text();
    pushEvent("alert", raw);
    return {
      service: "webhooks_sink",
      response: jsonResponse({ ok: true, received: true }, 200),
      responseSummary: { kind: "alert" },
    };
  }

  if (path === "/ops/heartbeat" && (req.method === "GET" || req.method === "POST")) {
    const raw = req.method === "POST" ? await req.text() : "";
    pushEvent("ops_heartbeat", raw);
    return {
      service: "webhooks_sink",
      response: new Response(null, { status: 204 }),
      responseSummary: { kind: "ops_heartbeat" },
    };
  }

  if ((path === "/backup/heartbeat" || path === "/ops/backup-heartbeat") && (req.method === "GET" || req.method === "POST")) {
    const raw = req.method === "POST" ? await req.text() : "";
    pushEvent("backup_heartbeat", raw);
    return {
      service: "webhooks_sink",
      response: new Response(null, { status: st.backupHeartbeatStatus }),
      responseSummary: { kind: "backup_heartbeat", status: st.backupHeartbeatStatus },
    };
  }

  if (path === "/marketing/attribution" && req.method === "POST") {
    const raw = await req.text();
    pushEvent("marketing_attribution", raw);
    return {
      service: "webhooks_sink",
      response: jsonResponse({ ok: true, recorded: true }, 200),
      responseSummary: { kind: "marketing_attribution" },
    };
  }

  if ((path === "/telemetry-sink" || path === "/ops/telemetry") && req.method === "POST") {
    const raw = await req.text();
    pushEvent("telemetry", raw);
    return {
      service: "webhooks_sink",
      response: jsonResponse({ ok: true, accepted: true }, 202),
      responseSummary: { kind: "telemetry" },
    };
  }

  return null;
}
