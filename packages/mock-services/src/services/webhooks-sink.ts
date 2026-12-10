/**
 * Stateful Webhooks, Heartbeats & Telemetry Sink Twin.
 *
 * Captures outbound ops alerts (`ALERT_WEBHOOK_URL` — JSON or Slack incoming webhooks),
 * ops/backup heartbeats (`OPS_HEARTBEAT_URL`, `BACKUP_HEARTBEAT_URL`), marketing
 * attribution webhooks (`MARKETING_ATTRIBUTION_URL`), and Cloudflare edge router
 * telemetry (`TELEMETRY_SINK_URL`).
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

const SLACK_WEBHOOK_KEYS = new Set([
  "text",
  "blocks",
  "attachments",
  "channel",
  "username",
  "icon_emoji",
  "icon_url",
  "unfurl_links",
  "unfurl_media",
  "mrkdwn",
  "thread_ts",
]);

function isSlackPayload(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  const hasSlackContent =
    typeof obj.text === "string" || Array.isArray(obj.blocks) || Array.isArray(obj.attachments);
  if (!hasSlackContent) return false;
  return keys.every((k) => SLACK_WEBHOOK_KEYS.has(k));
}

export async function handleWebhooksSinkRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();
  const st = getWebhooksSinkTwinState(ctx.state);

  const pushEvent = (kind: RecordedSinkEvent["kind"], bodyText: string, bodyJson?: unknown) => {
    st.events.push({
      kind,
      method: req.method,
      path,
      receivedAtMs: nowMs,
      bodyText: bodyText.slice(0, 8192),
      bodyJson: bodyJson !== undefined ? bodyJson : tryParseJson(bodyText),
    });
    if (st.events.length > 500) {
      st.events.splice(0, st.events.length - 500);
    }
  };

  const isSlackRoute =
    path === "/webhooks-sink/slack" ||
    path.startsWith("/webhooks-sink/slack/") ||
    path === "/ops/slack" ||
    path.startsWith("/ops/slack/") ||
    path.startsWith("/webhooks-sink/services/") ||
    path.startsWith("/services/");

  const isAlertRoute =
    path === "/ops/alert" ||
    path === "/webhooks-sink/ops/alert" ||
    path === "/webhooks-sink/alerts" ||
    isSlackRoute;

  if (isAlertRoute && req.method === "POST") {
    const raw = await req.text();
    const parsed = tryParseJson(raw);
    if (isSlackRoute) {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          service: "webhooks_sink",
          response: new Response("invalid_payload", {
            status: 400,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
          responseSummary: { kind: "alert", format: "slack", error: "invalid_payload" },
        };
      }
      const slackBody = parsed as Record<string, unknown>; if (!(typeof slackBody.text === "string" && slackBody.text.length > 0) && !(Array.isArray(slackBody.blocks) && slackBody.blocks.length > 0) && !(Array.isArray(slackBody.attachments) && slackBody.attachments.length > 0)) { return { service: "webhooks_sink", response: new Response("no_text", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } }), responseSummary: { kind: "alert", format: "slack", error: "no_text" } }; } ctx.state.webhooksSink.alerts.push({
        receivedAtMs: nowMs,
        format: "slack",
        body: parsed as Record<string, unknown>,
      });
      pushEvent("alert", raw, parsed);
      return {
        service: "webhooks_sink",
        response: new Response("ok", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
        responseSummary: { kind: "alert", format: "slack" },
      };
    }

    if (path.startsWith("/webhooks-sink/") && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
      return {
        service: "webhooks_sink",
        response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
      };
    }

    const slackFormatted = isSlackPayload(parsed) || url.searchParams.get("format") === "slack";
    const format: "slack" | "json" = slackFormatted ? "slack" : "json";
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      ctx.state.webhooksSink.alerts.push({
        receivedAtMs: nowMs,
        format,
        body: parsed as Record<string, unknown>,
      });
    }
    pushEvent("alert", raw, parsed);
    if (slackFormatted) {
      return {
        service: "webhooks_sink",
        response: new Response("ok", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
        responseSummary: { kind: "alert", format: "slack" },
      };
    }
    return {
      service: "webhooks_sink",
      response: jsonResponse({ ok: true, received: true }, 200),
      responseSummary: { kind: "alert", format: "json" },
    };
  }

  if (
    (path === "/ops/heartbeat" || path === "/webhooks-sink/ops/heartbeat") &&
    (req.method === "GET" || req.method === "POST")
  ) {
    const raw = req.method === "POST" ? await req.text() : url.search;
    ctx.state.webhooksSink.opsHeartbeats.push({
      receivedAtMs: nowMs,
      method: req.method,
      path,
      query: url.search,
    });
    pushEvent("ops_heartbeat", raw, req.method === "GET" ? { query: url.search } : undefined);
    return {
      service: "webhooks_sink",
      response: new Response(null, { status: 204 }),
      responseSummary: { kind: "ops_heartbeat" },
    };
  }

  if (
    (path === "/backup/heartbeat" ||
      path === "/ops/backup-heartbeat" ||
      path === "/webhooks-sink/backup/heartbeat") &&
    (req.method === "GET" || req.method === "POST")
  ) {
    const raw = req.method === "POST" ? await req.text() : url.search;
    ctx.state.webhooksSink.backupHeartbeats.push({
      receivedAtMs: nowMs,
      method: req.method,
      path,
      query: url.search,
    });
    pushEvent("backup_heartbeat", raw, req.method === "GET" ? { query: url.search } : undefined);
    return {
      service: "webhooks_sink",
      response: new Response(null, { status: st.backupHeartbeatStatus }),
      responseSummary: { kind: "backup_heartbeat", status: st.backupHeartbeatStatus },
    };
  }

  if (
    (path === "/marketing/attribution" || path === "/webhooks-sink/marketing/attribution") &&
    req.method === "POST"
  ) {
    const raw = await req.text();
    const parsed = tryParseJson(raw);
    if (path.startsWith("/webhooks-sink/") && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
      return {
        service: "webhooks_sink",
        response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
      };
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      ctx.state.webhooksSink.attributions.push({
        receivedAtMs: nowMs,
        body: parsed as Record<string, unknown>,
      });
    }
    pushEvent("marketing_attribution", raw, parsed);
    return {
      service: "webhooks_sink",
      response: jsonResponse({ ok: true, recorded: true }, 200),
      responseSummary: { kind: "marketing_attribution" },
    };
  }

  if (
    (path === "/telemetry-sink" || path === "/ops/telemetry" || path === "/telemetry/sink") &&
    req.method === "POST"
  ) {
    const raw = await req.text();
    pushEvent("telemetry", raw);
    const status = path === "/telemetry/sink" ? 200 : 202;
    return {
      service: path === "/telemetry/sink" ? "telemetry" : "webhooks_sink",
      response: jsonResponse({ ok: true, accepted: true, receivedAtMs: nowMs }, status),
      responseSummary: { kind: "telemetry" },
    };
  }

  if (path.startsWith("/webhooks-sink/")) {
    return {
      service: "webhooks_sink",
      response: jsonResponse({ ok: false, error: `Unknown sink path: ${req.method} ${path}` }, 404),
    };
  }

  return null;
}
