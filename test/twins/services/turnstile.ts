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
  /** Program a specific token to return a custom hostname or failure. */
  configureToken(token: string, result: { success: boolean; hostname?: string; errorCodes?: string[] }): void;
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
    tokenOverrides: Map<string, { success: boolean; hostname?: string; errorCodes?: string[] }>;
    usedTokens: Set<string>;
    mode: "pass" | "fail" | "timeout";
  }

  const store = new NamespaceStore<TurnstileState>(() => ({
    sites: makeDefaultSites(),
    tokenOverrides: new Map(),
    usedTokens: new Set(),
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
      if (ct.includes("application/json")) {
        try {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          secret = typeof parsed.secret === "string" ? parsed.secret : "";
          token = typeof parsed.response === "string" ? parsed.response : "";
        } catch {
          return jsonResponse({ success: false, "error-codes": ["bad-request"] }, 400);
        }
      } else {
        const params = new URLSearchParams(bodyText);
        secret = params.get("secret") ?? "";
        token = params.get("response") ?? "";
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

      if (st.mode === "fail" || token.startsWith("fail-")) {
        return jsonResponse({ success: false, "error-codes": ["invalid-input-response"] }, 200);
      }

      const override = st.tokenOverrides.get(token);
      if (override) {
        return jsonResponse(
          {
            success: override.success,
            ...(override.success
              ? {
                  hostname: override.hostname ?? site.hostname,
                  challenge_ts: new Date(clock.now()).toISOString(),
                }
              : { "error-codes": override.errorCodes ?? ["invalid-input-response"] }),
          },
          200,
        );
      }

      if (site.singleUse !== false) {
        const key = `${secret}:${token}`;
        if (st.usedTokens.has(key)) {
          return jsonResponse({ success: false, "error-codes": ["timeout-or-duplicate"] }, 200);
        }
        st.usedTokens.add(key);
      }

      return jsonResponse(
        {
          success: true,
          hostname: site.hostname,
          challenge_ts: new Date(clock.now()).toISOString(),
          "error-codes": [],
        },
        200,
      );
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
