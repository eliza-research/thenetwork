/**
 * Unified Zero-Egress Simulation Mode Bootstrap (`bootSimulationMode`).
 *
 * Boots a single loopback `MockServicesServer` (plus dedicated root-mounted loopback
 * HTTP origins for `@aws-sdk/client-s3` R2 and exact-origin Eliza Cloud), registers
 * isolated SigV4 buckets, constructs the full environment dictionary via
 * `buildMockServicesEnv`, and installs strict `installTwinFetch({ strict: true })`
 * so any unmapped external egress immediately fails closed with `TwinExternalLeakError`.
 */
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { startMockServices, type MockServicesOptions, type MockServicesServer } from "./index.ts";
import { handleCloudAuthRequest } from "./services/cloud-auth.ts";
import { handleS3Request, registerS3Bucket } from "./services/s3.ts";
import { buildMockServicesEnv, DEFAULT_SIM_R2_BUCKETS } from "./twin-env.ts";
import { installTwinFetch, type TwinFetchRewriteRule } from "./twin-fetch.ts";

export interface SimulationModeOptions extends MockServicesOptions {
  /** Install strict `createTwinFetch({ strict: true })` on `globalThis.fetch` (default: true). */
  installGlobalFetch?: boolean;
  /** Also guard raw Node `http`/`https` sockets so non-loopback calls fail closed (default: false). */
  guardNodeHttp?: boolean;
  /** Also apply `env` into `process.env` and restore on `stop()` (default: false). */
  applyProcessEnv?: boolean;
  /** Start dedicated root-mounted loopback servers for R2 and Eliza Cloud (default: true). */
  rootListeners?: boolean;
  /** Optional extra rewrite rules passed to `installTwinFetch`. */
  extraRules?: readonly TwinFetchRewriteRule[];
}

export interface SimulationModeRuntime {
  readonly mock: MockServicesServer;
  readonly r2Endpoint: string;
  readonly cloudOrigin: string;
  readonly env: Record<string, string>;
  readonly restoreFetch: () => void;
  stop: (force?: boolean) => Promise<void>;
}

export async function bootSimulationMode(opts: SimulationModeOptions = {}): Promise<SimulationModeRuntime> {
  const mock = await startMockServices(opts);
  const state = mock.registry.session("default");
  registerS3Bucket(state, DEFAULT_SIM_R2_BUCKETS.photos);
  registerS3Bucket(state, DEFAULT_SIM_R2_BUCKETS.backups);
  registerS3Bucket(state, DEFAULT_SIM_R2_BUCKETS.trajectories);

  let r2Server: HttpServer | undefined;
  let cloudServer: HttpServer | undefined;
  const prevEnv: Array<[string, string | undefined]> = [];
  const restoreEnv = (): void => {
    for (const [k, prev] of prevEnv) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    prevEnv.length = 0;
  };

  try {
    if (opts.rootListeners !== false) {
      const makeCtx = (req: Request) => {
        const sessionId =
          req.headers.get("x-vibestack-namespace")?.trim() ||
          req.headers.get("x-mock-session")?.trim() ||
          "default";
        return {
          registry: mock.registry,
          chaos: mock.chaos,
          webhooks: mock.webhooks,
          state: mock.registry.session(sessionId),
          baseUrl: mock.url,
        };
      };
      const listenAtRoot = (path: "/s3/" | "/cloud/") => serveHttp({
        hostname: opts.hostname ?? "127.0.0.1",
        port: 0,
        fetch: async (req) => {
          const started = performance.now();
          const ctx = makeCtx(req);
          const handle = path === "/s3/" ? handleS3Request : handleCloudAuthRequest;
          const result = await handle(ctx, req, new URL(req.url), { rootMounted: true });
          if (!result) return new Response("Not Found", { status: 404 });
          mock.traffic.record({
            simTimeMs: ctx.registry.clock.now(),
            sessionId: ctx.state.sessionId,
            service: result.service,
            method: req.method,
            path,
            status: result.response.status,
            latencyMs: Math.round(performance.now() - started),
            requestSummary: {},
            responseSummary: {},
          });
          return result.response;
        },
      });
      r2Server = await listenAtRoot("/s3/");
      cloudServer = await listenAtRoot("/cloud/");
    }

    const r2Endpoint = r2Server ? r2Server.url.toString().replace(/\/$/, "") : `${mock.url}/s3`;
    const cloudOrigin = cloudServer ? cloudServer.url.toString().replace(/\/$/, "") : `${mock.url}/cloud`;
    const env = buildMockServicesEnv({
      baseUrl: mock.url,
      r2Endpoint,
      cloudOrigin,
    });

    if (opts.applyProcessEnv) {
      for (const [k, v] of Object.entries(env)) {
        prevEnv.push([k, process.env[k]]);
        process.env[k] = v;
      }
    }

    const installed =
      opts.installGlobalFetch !== false
        ? installTwinFetch({
            mockBaseUrl: mock.url,
            strict: true,
            guardNodeHttp: opts.guardNodeHttp === true,
            env,
            extraRules: opts.extraRules,
          })
        : { restore: () => {} };

    let stopped = false;
    return {
      mock,
      r2Endpoint,
      cloudOrigin,
      env,
      restoreFetch: installed.restore,
      stop: async (force = false) => {
        if (stopped) return;
        stopped = true;
        installed.restore();
        restoreEnv();
        await Promise.all([
          r2Server?.stop(force),
          cloudServer?.stop(force),
          mock.stop(force),
        ]);
      },
    };
  } catch (err) {
    // A failed boot must not leave the simulation env pointing at stopped servers.
    restoreEnv();
    await Promise.all([r2Server?.stop(true), cloudServer?.stop(true), mock.stop(true)]);
    throw err;
  }
}
