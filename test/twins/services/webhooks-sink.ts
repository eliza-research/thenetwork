import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";
import type { LoopbackTlsBundle } from "../tls.ts";

export interface RecordedAlert {
  receivedAtMs: number;
  format: "slack" | "json";
  body: Record<string, unknown>;
}

export interface RecordedHeartbeat {
  receivedAtMs: number;
  method: string;
  path: string;
  query: string;
}

export interface RecordedAttribution {
  receivedAtMs: number;
  body: Record<string, unknown>;
}

export interface WebhooksSinkTwinOptions {
  clock?: Clock;
  traffic?: TrafficRecorder;
  /** TLS bundle required for the HTTPS-only `BACKUP_HEARTBEAT_URL` listener. */
  tls: LoopbackTlsBundle;
}

export interface WebhooksSinkTwin {
  readonly server: TwinServer;
  readonly httpsServer: TwinServer;
  readonly alertWebhookUrl: string;
  readonly opsHeartbeatUrl: string;
  readonly backupHeartbeatUrl: string;
  readonly marketingAttributionUrl: string;
  readonly alerts: RecordedAlert[];
  readonly opsHeartbeats: RecordedHeartbeat[];
  readonly backupHeartbeats: RecordedHeartbeat[];
  readonly attributions: RecordedAttribution[];
  fault(rule: FaultRule): void;
  faultHttps(rule: FaultRule): void;
  clearFaults(): void;
  setBackupHeartbeatStatus(status: number): void;
  reset(): void;
  stop(): Promise<void>;
}

export async function createWebhooksSinkTwin(opts: WebhooksSinkTwinOptions): Promise<WebhooksSinkTwin> {
  const clock = opts.clock ?? new SimClock();
  const alerts: RecordedAlert[] = [];
  const opsHeartbeats: RecordedHeartbeat[] = [];
  const backupHeartbeats: RecordedHeartbeat[] = [];
  const attributions: RecordedAttribution[] = [];
  let backupHeartbeatStatus = 204;

  const resetState = () => {
    alerts.length = 0;
    opsHeartbeats.length = 0;
    backupHeartbeats.length = 0;
    attributions.length = 0;
    backupHeartbeatStatus = 204;
  };

  let server!: TwinServer;
  server = await createTwinServer({
    service: "webhooks-sink",
    clock,
    traffic: opts.traffic,
    onReset: () => resetState(),
    getState: () => ({
      service: "webhooks-sink",
      recordedRequests: server.records().length,
      armedFaults: server.faults.list().length,
      alerts: alerts.length,
      opsHeartbeats: opsHeartbeats.length,
      backupHeartbeats: backupHeartbeats.length,
      attributions: attributions.length,
      backupHeartbeatStatus,
    }),
    handler: async ({ req, url, bodyText }) => {
      // 1. Ops Alert Webhook (JSON or Slack { text })
      if (req.method === "POST" && url.pathname === "/ops/alert") {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "invalid_json" }, 400);
        }
        const keys = Object.keys(body);
        const format = keys.length === 1 && keys[0] === "text" ? "slack" : "json";
        alerts.push({ receivedAtMs: clock.now(), format, body });
        return jsonResponse({ ok: true }, 200);
      }

      // 2. Ops Heartbeat
      if ((req.method === "GET" || req.method === "POST") && url.pathname === "/ops/heartbeat") {
        opsHeartbeats.push({
          receivedAtMs: clock.now(),
          method: req.method,
          path: url.pathname,
          query: url.search,
        });
        return new Response(null, { status: 204 });
      }

      // 3. Marketing Attribution Sink
      if (req.method === "POST" && url.pathname === "/marketing/attribution") {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "invalid_json" }, 400);
        }
        attributions.push({ receivedAtMs: clock.now(), body });
        return jsonResponse({ ok: true }, 200);
      }

      return jsonResponse({ ok: false, error: `Unknown sink path: ${req.method} ${url.pathname}` }, 404);
    },
  });

  // 4. Backup Heartbeat (strictly HTTPS via tls.ts)
  let httpsServer!: TwinServer;
  httpsServer = await createTwinServer({
    service: "webhooks-sink-https",
    clock,
    traffic: opts.traffic,
    tls: opts.tls,
    onReset: () => {
      backupHeartbeats.length = 0;
      backupHeartbeatStatus = 204;
    },
    getState: () => ({
      service: "webhooks-sink-https",
      recordedRequests: httpsServer.records().length,
      armedFaults: httpsServer.faults.list().length,
      backupHeartbeats: backupHeartbeats.length,
      backupHeartbeatStatus,
    }),
    handler: async ({ req, url }) => {
      if ((req.method === "GET" || req.method === "POST") && url.pathname === "/backup/heartbeat") {
        backupHeartbeats.push({
          receivedAtMs: clock.now(),
          method: req.method,
          path: url.pathname,
          query: url.search,
        });
        return new Response(null, { status: backupHeartbeatStatus });
      }
      return jsonResponse({ ok: false, error: `Unknown HTTPS sink path: ${req.method} ${url.pathname}` }, 404);
    },
  });

  return {
    server,
    httpsServer,
    alertWebhookUrl: `${server.origin}/ops/alert`,
    opsHeartbeatUrl: `${server.origin}/ops/heartbeat`,
    backupHeartbeatUrl: `${httpsServer.origin}/backup/heartbeat`,
    marketingAttributionUrl: `${server.origin}/marketing/attribution`,
    alerts,
    opsHeartbeats,
    backupHeartbeats,
    attributions,
    fault: (rule) => server.fault(rule),
    faultHttps: (rule) => httpsServer.fault(rule),
    clearFaults() {
      server.clearFaults();
      httpsServer.clearFaults();
    },
    setBackupHeartbeatStatus(status) {
      backupHeartbeatStatus = status;
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      httpsServer.clearFaults();
      httpsServer.clearTraffic();
      resetState();
    },
    async stop() {
      await Promise.all([server.stop(), httpsServer.stop()]);
    },
  };
}
