import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";
import type { LoopbackTlsBundle } from "../tls.ts";

const TRANSPARENT_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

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

export interface RecordedTelemetry {
  receivedAtMs: number;
  body: Record<string, unknown>;
}

export interface RecordedTileRequest {
  receivedAtMs: number;
  z: number;
  x: number;
  y: number;
}

interface WebhooksSinkNamespaceState {
  alerts: RecordedAlert[];
  opsHeartbeats: RecordedHeartbeat[];
  backupHeartbeats: RecordedHeartbeat[];
  attributions: RecordedAttribution[];
  telemetryEvents: RecordedTelemetry[];
  tileRequests: RecordedTileRequest[];
  backupHeartbeatStatus: number;
}

export interface WebhooksSinkTwinOptions {
  clock?: Clock;
  traffic?: TrafficRecorder;
  tls: LoopbackTlsBundle;
}

export interface WebhooksSinkTwin {
  readonly server: TwinServer;
  readonly httpsServer: TwinServer;
  readonly alertWebhookUrl: string;
  readonly opsHeartbeatUrl: string;
  readonly backupHeartbeatUrl: string;
  readonly marketingAttributionUrl: string;
  readonly telemetrySinkUrl: string;
  readonly tileUrlTemplate: string;
  readonly alerts: RecordedAlert[];
  readonly opsHeartbeats: RecordedHeartbeat[];
  readonly backupHeartbeats: RecordedHeartbeat[];
  readonly attributions: RecordedAttribution[];
  readonly telemetryEvents: RecordedTelemetry[];
  readonly tileRequests: RecordedTileRequest[];
  fault(rule: FaultRule): void;
  faultHttps(rule: FaultRule): void;
  clearFaults(): void;
  setBackupHeartbeatStatus(status: number, namespace?: string): void;
  reset(namespace?: string): void;
  stop(): Promise<void>;
}

function createEmptyState(): WebhooksSinkNamespaceState {
  return {
    alerts: [],
    opsHeartbeats: [],
    backupHeartbeats: [],
    attributions: [],
    telemetryEvents: [],
    tileRequests: [],
    backupHeartbeatStatus: 204,
  };
}

export async function createWebhooksSinkTwin(opts: WebhooksSinkTwinOptions): Promise<WebhooksSinkTwin> {
  const clock = opts.clock ?? new SimClock();
  const states = new Map<string, WebhooksSinkNamespaceState>();
  const defaultState = createEmptyState();
  states.set("default", defaultState);

  const stateOf = (namespace?: string): WebhooksSinkNamespaceState => {
    const ns = namespace && namespace.trim() ? namespace.trim() : "default";
    let st = states.get(ns);
    if (!st) {
      st = createEmptyState();
      states.set(ns, st);
    }
    return st;
  };

  const resetHttpState = (namespace?: string): void => {
    if (!namespace) {
      states.clear();
      defaultState.alerts.length = 0;
      defaultState.opsHeartbeats.length = 0;
      defaultState.backupHeartbeats.length = 0;
      defaultState.attributions.length = 0;
      defaultState.telemetryEvents.length = 0;
      defaultState.tileRequests.length = 0;
      defaultState.backupHeartbeatStatus = 204;
      states.set("default", defaultState);
      return;
    }
    if (namespace === "default") {
      defaultState.alerts.length = 0;
      defaultState.opsHeartbeats.length = 0;
      defaultState.backupHeartbeats.length = 0;
      defaultState.attributions.length = 0;
      defaultState.telemetryEvents.length = 0;
      defaultState.tileRequests.length = 0;
      defaultState.backupHeartbeatStatus = 204;
      return;
    }
    states.delete(namespace);
  };

  const resetHttpsState = (namespace?: string): void => {
    if (!namespace) {
      for (const st of states.values()) {
        st.backupHeartbeats.length = 0;
        st.backupHeartbeatStatus = 204;
      }
      return;
    }
    const st = states.get(namespace);
    if (st) {
      st.backupHeartbeats.length = 0;
      st.backupHeartbeatStatus = 204;
    }
  };

  let server!: TwinServer;
  server = await createTwinServer({
    service: "webhooks-sink",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => resetHttpState(ns),
    listNamespaces: () => states.keys(),
    getState: (ns) => {
      const st = stateOf(ns);
      return {
        service: "webhooks-sink",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        alerts: st.alerts.length,
        opsHeartbeats: st.opsHeartbeats.length,
        backupHeartbeats: st.backupHeartbeats.length,
        attributions: st.attributions.length,
        telemetryEvents: st.telemetryEvents.length,
        tileRequests: st.tileRequests.length,
        backupHeartbeatStatus: st.backupHeartbeatStatus,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = stateOf(namespace);
      if (req.method === "POST" && (url.pathname === "/ops/alert" || url.pathname.startsWith("/services/"))) {
        const isSlackPath = url.pathname.startsWith("/services/");
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return isSlackPath
            ? new Response("invalid_payload", {
                status: 400,
                headers: { "content-type": "text/plain; charset=utf-8" },
              })
            : jsonResponse({ ok: false, error: "invalid_json" }, 400);
        }
        const keys = Object.keys(body);
        const format = isSlackPath || (keys.length === 1 && keys[0] === "text") ? "slack" : "json";
        st.alerts.push({ receivedAtMs: clock.now(), format, body });
        if (format === "slack") {
          return new Response("ok", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        return jsonResponse({ ok: true }, 200);
      }

      if ((req.method === "GET" || req.method === "POST") && url.pathname === "/ops/heartbeat") {
        st.opsHeartbeats.push({
          receivedAtMs: clock.now(),
          method: req.method,
          path: url.pathname,
          query: url.search,
        });
        return new Response(null, { status: 204 });
      }

      if (req.method === "POST" && url.pathname === "/marketing/attribution") {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "invalid_json" }, 400);
        }
        st.attributions.push({ receivedAtMs: clock.now(), body });
        return jsonResponse({ ok: true }, 200);
      }

      if (req.method === "POST" && url.pathname === "/telemetry/sink") {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "invalid_json" }, 400);
        }
        st.telemetryEvents.push({ receivedAtMs: clock.now(), body });
        return jsonResponse({ ok: true }, 200);
      }

      const tileMatch = /^\/tiles\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(url.pathname);
      if ((req.method === "GET" || req.method === "HEAD") && tileMatch) {
        const z = Number(tileMatch[1]);
        const x = Number(tileMatch[2]);
        const y = Number(tileMatch[3]);
        st.tileRequests.push({ receivedAtMs: clock.now(), z, x, y });
        return new Response(req.method === "HEAD" ? null : new Uint8Array(TRANSPARENT_1X1_PNG), {
          status: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(TRANSPARENT_1X1_PNG.byteLength),
            "cache-control": "public, max-age=86400",
            "access-control-allow-origin": "*",
          },
        });
      }

      return jsonResponse({ ok: false, error: `Unknown sink path: ${req.method} ${url.pathname}` }, 404);
    },
  });

  let httpsServer!: TwinServer;
  httpsServer = await createTwinServer({
    service: "webhooks-sink-https",
    clock,
    traffic: opts.traffic,
    tls: opts.tls,
    onReset: (ns) => resetHttpsState(ns),
    getState: (ns) => {
      const st = stateOf(ns);
      return {
        service: "webhooks-sink-https",
        namespace: ns ?? "default",
        recordedRequests: httpsServer.records().length,
        armedFaults: httpsServer.faults.list().length,
        backupHeartbeats: st.backupHeartbeats.length,
        backupHeartbeatStatus: st.backupHeartbeatStatus,
      };
    },
    handler: async ({ req, url, namespace }) => {
      const st = stateOf(namespace);
      if ((req.method === "GET" || req.method === "POST") && url.pathname === "/backup/heartbeat") {
        st.backupHeartbeats.push({
          receivedAtMs: clock.now(),
          method: req.method,
          path: url.pathname,
          query: url.search,
        });
        return new Response(null, { status: st.backupHeartbeatStatus });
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
    telemetrySinkUrl: `${server.origin}/telemetry/sink`,
    tileUrlTemplate: `${server.origin}/tiles/{z}/{x}/{y}.png`,
    alerts: defaultState.alerts,
    opsHeartbeats: defaultState.opsHeartbeats,
    backupHeartbeats: defaultState.backupHeartbeats,
    attributions: defaultState.attributions,
    telemetryEvents: defaultState.telemetryEvents,
    tileRequests: defaultState.tileRequests,
    fault: (rule) => server.fault(rule),
    faultHttps: (rule) => httpsServer.fault(rule),
    clearFaults() {
      server.clearFaults();
      httpsServer.clearFaults();
    },
    setBackupHeartbeatStatus(status, namespace) {
      stateOf(namespace).backupHeartbeatStatus = status;
    },
    reset(namespace) {
      if (!namespace || namespace === "default") {
        server.clearFaults();
        server.clearTraffic();
        httpsServer.clearFaults();
        httpsServer.clearTraffic();
      }
      resetHttpState(namespace);
    },
    async stop() {
      await Promise.all([server.stop(), httpsServer.stop()]);
    },
  };
}
