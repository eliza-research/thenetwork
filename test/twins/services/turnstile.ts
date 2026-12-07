import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  jsonResponse,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";

export interface TurnstileSiteConfig {
  hostname: string;
  /** Optional: reject replay of the same token. */
  singleUse?: boolean;
  /** Optional default action echoed on siteverify responses. */
  action?: string;
  /** Optional default cdata echoed on siteverify responses. */
  cdata?: string;
}

export interface TurnstileTwinOptions {
  /** Default secret key -> site hostname map (real Turnstile returns the site's configured hostname, never reading hostname from the client). */
  sites?: Record<string, TurnstileSiteConfig>;
  defaultSecret?: string;
  defaultSiteKey?: string;
  defaultHostname?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface TurnstileTwin {
  readonly server: TwinServer;
  readonly verifyUrl: string;
  readonly scriptUrl: string;
  readonly defaultSecret: string;
  readonly defaultSiteKey: string;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Register or update a Turnstile site secret -> configured hostname mapping. */
  registerSite(secret: string, config: TurnstileSiteConfig): void;
  /** Program a specific token to return a custom hostname, action, cdata, or failure. */
  configureToken(
    token: string,
    result: { success: boolean; hostname?: string; action?: string; cdata?: string; errorCodes?: string[] },
  ): void;
  /** Switch global verification mode: pass (default), fail, or timeout. */
  setMode(mode: "pass" | "fail" | "timeout"): void;
  reset(): void;
  stop(): Promise<void>;
}

export async function createTurnstileTwin(opts: TurnstileTwinOptions = {}): Promise<TurnstileTwin> {
  const clock = opts.clock ?? new SimClock();
  const defaultSecret = opts.defaultSecret ?? "twin-turnstile-secret-key";
  const defaultSiteKey = opts.defaultSiteKey ?? "twin-turnstile-site-key";
  const defaultHostname = opts.defaultHostname ?? "ntwrk.party";

  const makeDefaultSites = () =>
    new Map<string, TurnstileSiteConfig>(
      Object.entries(
        opts.sites ?? {
          [defaultSecret]: { hostname: defaultHostname, singleUse: true },
        },
      ),
    );

  interface TurnstileState {
    sites: Map<string, TurnstileSiteConfig>;
    tokenOverrides: Map<
      string,
      { success: boolean; hostname?: string; action?: string; cdata?: string; errorCodes?: string[] }
    >;
    usedTokens: Set<string>;
    idempotentResponses: Map<string, { token: string; body: Record<string, unknown> }>;
    mode: "pass" | "fail" | "timeout";
  }

  const store = new NamespaceStore<TurnstileState>(() => ({
    sites: makeDefaultSites(),
    tokenOverrides: new Map(),
    usedTokens: new Set(),
    idempotentResponses: new Map(),
    mode: "pass",
  }));

  let server!: TwinServer;
  server = await createTwinServer({
    service: "turnstile",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => store.reset(ns),
    listNamespaces: () => store.namespaces(),
    getState: (ns) => {
      const st = store.get(ns);
      return {
        service: "turnstile",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        sites: st.sites.size,
        tokenOverrides: st.tokenOverrides.size,
        usedTokens: st.usedTokens.size,
        mode: st.mode,
      };
    },
    handler: async ({ req, url, bodyText, namespace }) => {
      const st = store.get(namespace);
      if (req.method === "GET" && url.pathname === "/turnstile/v0/api.js") {
        const widgetScript = [
          "(function(){",
          "var seq=0;",
          `var mode=${JSON.stringify(st.mode)};`,
          "window.turnstile={",
          "render:function(el,o){",
          "var id='twin-widget-'+(++seq);",
          "var box=document.createElement('div');",
          "box.setAttribute('data-turnstile-twin',id);",
          "box.setAttribute('data-sitekey',String((o&&o.sitekey)||''));",
          "el.appendChild(box);",
          "setTimeout(function(){",
          "if(!o)return;",
          "if(mode==='fail'){if(typeof o['error-callback']==='function')o['error-callback']('twin-fail');}",
          "else if(mode!=='timeout'){if(typeof o.callback==='function')o.callback('twin-turnstile-token-'+seq);}",
          "},0);",
          "return id;",
          "},",
          "remove:function(id){",
          "var n=document.querySelector('[data-turnstile-twin=\"'+id+'\"]');",
          "if(n&&n.parentNode)n.parentNode.removeChild(n);",
          "}",
          "};",
          "})();",
        ].join("");
        return new Response(widgetScript, {
          status: 200,
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }

      if (req.method !== "POST" || url.pathname !== "/turnstile/v0/siteverify") {
        return jsonResponse({ success: false, "error-codes": ["not-found"] }, 404);
      }

      if (st.mode === "timeout") {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          req.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return jsonResponse({ success: false, "error-codes": ["timeout-or-duplicate"] }, 200);
      }

      const ct = (req.headers.get("content-type") ?? "").toLowerCase();
      let secret = "";
      let token = "";
      let reqAction: string | undefined;
      let reqCdata: string | undefined;
      let idempotencyKey: string | undefined;
      if (ct.includes("application/json")) {
        try {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          secret = typeof parsed.secret === "string" ? parsed.secret : "";
          token = typeof parsed.response === "string" ? parsed.response : "";
          reqAction = typeof parsed.action === "string" && parsed.action.trim() ? parsed.action.trim() : undefined;
          reqCdata = typeof parsed.cdata === "string" && parsed.cdata.trim() ? parsed.cdata.trim() : undefined;
          idempotencyKey =
            typeof parsed.idempotency_key === "string" && parsed.idempotency_key.trim()
              ? parsed.idempotency_key.trim()
              : undefined;
        } catch {
          return jsonResponse({ success: false, "error-codes": ["bad-request"] }, 400);
        }
      } else {
        const params = new URLSearchParams(bodyText);
        secret = params.get("secret") ?? "";
        token = params.get("response") ?? "";
        reqAction = params.get("action")?.trim() || undefined;
        reqCdata = params.get("cdata")?.trim() || undefined;
        idempotencyKey = params.get("idempotency_key")?.trim() || undefined;
      }

      if (!secret) {
        return jsonResponse({ success: false, "error-codes": ["missing-input-secret"] }, 200);
      }
      const site = st.sites.get(secret);
      if (!site) {
        return jsonResponse({ success: false, "error-codes": ["invalid-input-secret"] }, 200);
      }
      if (!token) {
        return jsonResponse({ success: false, "error-codes": ["missing-input-response"] }, 200);
      }

      if (idempotencyKey) {
        const idemCacheKey = `${secret}:${idempotencyKey}`;
        const prior = st.idempotentResponses.get(idemCacheKey);
        if (prior && prior.token === token) {
          return jsonResponse(prior.body, 200);
        }
      }

      if (st.mode === "fail" || token.startsWith("fail-")) {
        const failBody = { success: false, "error-codes": ["invalid-input-response"] };
        if (idempotencyKey) {
          st.idempotentResponses.set(`${secret}:${idempotencyKey}`, { token, body: failBody });
        }
        return jsonResponse(failBody, 200);
      }

      const testingKey =
        secret.startsWith("1x0000") ||
        secret.startsWith("2x0000") ||
        secret.startsWith("3x0000") ||
        secret.startsWith("twin-") ||
        secret === defaultSecret;
      const override = st.tokenOverrides.get(token);
      if (override) {
        const action = override.action ?? reqAction ?? site.action;
        const cdata = override.cdata ?? reqCdata ?? site.cdata;
        const overrideBody: Record<string, unknown> = override.success
          ? {
              success: true,
              hostname: override.hostname ?? site.hostname,
              challenge_ts: new Date(clock.now()).toISOString(),
              "error-codes": [],
              ...(action !== undefined ? { action } : {}),
              ...(cdata !== undefined ? { cdata } : {}),
              metadata: { result_with_testing_key: testingKey },
            }
          : {
              success: false,
              "error-codes": override.errorCodes ?? ["invalid-input-response"],
            };
        if (idempotencyKey) {
          st.idempotentResponses.set(`${secret}:${idempotencyKey}`, { token, body: overrideBody });
        }
        return jsonResponse(overrideBody, 200);
      }

      if (site.singleUse !== false) {
        const key = `${secret}:${token}`;
        if (st.usedTokens.has(key)) {
          return jsonResponse({ success: false, "error-codes": ["timeout-or-duplicate"] }, 200);
        }
        st.usedTokens.add(key);
      }

      const action = reqAction ?? site.action;
      const cdata = reqCdata ?? site.cdata;
      const okBody: Record<string, unknown> = {
        success: true,
        hostname: site.hostname,
        challenge_ts: new Date(clock.now()).toISOString(),
        "error-codes": [],
        ...(action !== undefined ? { action } : {}),
        ...(cdata !== undefined ? { cdata } : {}),
        metadata: { result_with_testing_key: testingKey },
      };
      if (idempotencyKey) {
        st.idempotentResponses.set(`${secret}:${idempotencyKey}`, { token, body: okBody });
      }
      return jsonResponse(okBody, 200);
    },
  });

  return {
    server,
    verifyUrl: `${server.origin}/turnstile/v0/siteverify`,
    scriptUrl: `${server.origin}/turnstile/v0/api.js`,
    defaultSecret,
    defaultSiteKey,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    registerSite(secret, config) {
      store.defaultState.sites.set(secret, { ...config });
    },
    configureToken(token, result) {
      store.defaultState.tokenOverrides.set(token, { ...result });
    },
    setMode(next) {
      store.defaultState.mode = next;
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      store.reset();
    },
    stop: () => server.stop(),
  };
}
