import { serveHttp } from "../../packages/core/src/runtime/http.ts";
// Local dev server for the four app sites (apps/<domain>).
//   pnpm run sites:dev                 all four: ntwrk 5101, love 5102, career 5103, friendship 5104
//   pnpm run sites:dev love career       only some
// Each site is prerendered by the shared React app into apps/<domain>/dist and rebuilt on change.
// The backend paths of the production router (apps/site/deploy/router.ts: /api/*, /mcp, /oauth/*,
// /.well-known/oauth-*) are proxied to PLATFORM_API_ORIGIN (default http://127.0.0.1:8790), the
// shared backend. With PLATFORM_PROXY_SECRET set (apps/backend/dev.ts sets it) those paths run
// through the production router's own code (apps/site/deploy/router.ts handle) with the visitor IP 127.0.0.1, so
// the backend sees exactly the signed headers it sees in production. Without a secret (sites:dev alone,
// against the legacy service on :8790) it sends X-Forwarded-Host: <site domain> instead. When the API is down, those paths answer 502 {ok:false, error:"api_unreachable"} and the
// pages show an inline error. Nothing here sends a text message or calls a paid service.
import { fileAt } from "../../packages/core/src/runtime/files.ts";
import { existsSync, statSync, watch } from "node:fs";
import { join, resolve, sep } from "node:path";
import { handle as routerHandle, isBackendPath, isProxyHeader, retiredSitePage, updateHandoffPage } from "./deploy/router.ts";
import { devShortcutsAllowed, type Env } from "../../packages/platform/src/env.ts";
import { devTurnstileBypassFromEnv } from "../../packages/platform/src/turnstile.ts";
import { installTwinFetch } from "@vibestack/thenetwork/twin-fetch.ts";
import { APPS_DIR, PAGE_FILES, SITES, buildSite, resetSiteApp, securityHeaders, site as findSite, type Site } from "./sites.ts";

const HOP = ["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "accept-encoding"];
/** Client-set IP headers are dropped: the backend never takes a rate-limit bucket from a header a browser sets. */
const CLIENT_IP = ["cf-connecting-ip", "x-real-ip", "x-forwarded-for", "true-client-ip", "forwarded", "x-test-client-ip"];
const LOOPBACK_IPV4_RE = /^127\.0\.0\.([1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-4])$/;

export function resolveDevClientIp(req: Request, env: Env = process.env): string {
  const enabled = env.PLATFORM_DEV_TEST_IP_HEADER;
  if (!enabled) return "127.0.0.1";
  if (enabled !== "1") throw new Error('PLATFORM_DEV_TEST_IP_HEADER must be "1" or unset');
  if (!devShortcutsAllowed(env)) throw new Error("PLATFORM_DEV_TEST_IP_HEADER is refused outside PLATFORM_ENV=dev");
  const candidate = req.headers.get("x-test-client-ip")?.trim();
  return candidate && LOOPBACK_IPV4_RE.test(candidate) ? candidate : "127.0.0.1";
}

export interface DevOptions {
  port: number;
  apiOrigin: string;
  outdir: string;
  /** Sign forwarded requests like the production router (apps/site/deploy/router.ts). Default: env PLATFORM_PROXY_SECRET. */
  proxySecret?: string;
  /** Sink URL for local /_t and /r/* telemetry events. Default: env TELEMETRY_SINK_URL. */
  telemetrySinkUrl?: string;
  /** The router's clock for the signature time (default Date.now; tests pass the service's clock). */
  now?: () => number;
  env?: Env;
}

async function proxy(
  req: Request,
  s: Site,
  apiOrigin: string,
  secret?: string,
  now: () => number = Date.now,
  opts: { env?: Env } = {},
): Promise<Response> {
  const url = new URL(req.url);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const clientIp = resolveDevClientIp(req, opts.env ?? process.env);
  let upstream: Response;
  if (secret) {
    // The production router: it strips every client proxy and IP header and signs the platform contract.
    const h = new Headers(req.headers);
    for (const k of CLIENT_IP) h.delete(k);
    h.set("cf-connecting-ip", clientIp);
    const routed = new Request(req.url, { method: req.method, headers: h, body: hasBody ? await req.arrayBuffer() : undefined });
    const env = { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) }, BACKEND_ORIGIN: apiOrigin, APP_ID: s.app, SITE_HOST: s.domain, PLATFORM_PROXY_SECRET: secret };
    upstream = await routerHandle(routed, env, ((u: string, init: RequestInit) => fetch(u, { ...init, signal: AbortSignal.timeout(15_000) })) as typeof fetch, now);
  } else {
    const headers = new Headers();
    req.headers.forEach((v, k) => {
      if (!HOP.includes(k) && !CLIENT_IP.includes(k) && !isProxyHeader(k) && k !== "x-forwarded-host") headers.set(k, v);
    });
    headers.set("x-forwarded-host", s.domain);
    headers.set("x-forwarded-proto", "http");
    try {
      upstream = await fetch(apiOrigin + url.pathname + url.search, {
        method: req.method,
        headers,
        body: hasBody ? await req.arrayBuffer() : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return Response.json({ ok: false, error: "api_unreachable" }, { status: 502 });
    }
  }
  const out = new Headers();
  upstream.headers.forEach((v, k) => {
    if (k !== "set-cookie" && !HOP.includes(k) && k !== "content-encoding") out.set(k, v);
  });
  // Cookies bind to the dev host: drop any Domain= the backend set for the real domain.
  for (const c of upstream.headers.getSetCookie()) out.append("set-cookie", c.replace(/;\s*domain=[^;]*/gi, ""));
  if (upstream.status === 204 || upstream.status === 304) return new Response(null, { status: upstream.status, headers: out });
  return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: out });
}

function file(outdir: string, pathname: string): { path: string; status: number } | null {
  let p: string;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (p.includes("\0")) return null;
  const root = resolve(outdir);
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const handoffPath = resolve(root, PAGE_FILES.UpdateHandoffPage);
  const candidates = p === "/" ? ["index.html"] : [p.slice(1) + ".html", p.slice(1)];
  for (const c of candidates) {
    // Cloudflare reads these files; it never serves them.
    if (c === "_headers" || c === "_redirects") return null;
    const full = resolve(root, c);
    if (!full.startsWith(rootPrefix)) return null;
    if (full === handoffPath) return null;
    if (existsSync(full) && statSync(full).isFile()) return { path: full, status: 200 };
  }
  const nf = resolve(root, "404.html");
  return existsSync(nf) ? { path: nf, status: 404 } : null;
}

export async function serveSite(s: Site, opts: DevOptions) {
  const secret = opts.proxySecret ?? process.env.PLATFORM_PROXY_SECRET ?? undefined;
  return await serveHttp({
    port: opts.port,
    hostname: "127.0.0.1",
    async fetch(req) {
      const handoff = await updateHandoffPage(req, s.app, async () => {
        const template = join(opts.outdir, PAGE_FILES.UpdateHandoffPage);
        return existsSync(template) ? new Response(await fileAt(template).blob()) : new Response(null, { status: 404 });
      });
      if (handoff) return handoff;
      const retired = retiredSitePage(req, s.app);
      if (retired) return retired;
      const url = new URL(req.url);
      if (url.pathname === "/_t" || url.pathname.startsWith("/r/")) {
        const clientIp = resolveDevClientIp(req, opts.env ?? process.env);
        const h = new Headers(req.headers);
        for (const k of CLIENT_IP) h.delete(k);
        h.set("cf-connecting-ip", clientIp);
        const hasBody = req.method !== "GET" && req.method !== "HEAD";
        const routed = new Request(req.url, { method: req.method, headers: h, body: hasBody ? await req.arrayBuffer() : undefined });
        const sinkUrl = opts.telemetrySinkUrl ?? (opts.env ?? process.env).TELEMETRY_SINK_URL;
        return routerHandle(
          routed,
          {
            ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
            BACKEND_ORIGIN: opts.apiOrigin,
            APP_ID: s.app,
            SITE_HOST: s.domain,
            ...(secret ? { PLATFORM_PROXY_SECRET: secret } : {}),
            ...(sinkUrl ? { TELEMETRY_SINK_URL: sinkUrl } : {}),
          },
          fetch,
          opts.now,
        );
      }
      if (isBackendPath(url.pathname)) return proxy(req, s, opts.apiOrigin, secret || undefined, opts.now, { env: opts.env });
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
        // Same-origin only: "//evil.example/" and "/\evil.example/" must not become protocol-relative redirects.
        const to = "/" + url.pathname.replace(/^[\\/]+/, "").replace(/\/+$/, "");
        return new Response(null, { status: 308, headers: { location: to + url.search } });
      }
      const f = file(opts.outdir, url.pathname);
      if (!f) return new Response("Not found", { status: 404 });
      const headers: Record<string, string> = { "cache-control": "no-store", ...securityHeaders(s.key, opts.env) };
      if (f.path.endsWith(".md")) headers["content-type"] = "text/plain; charset=utf-8";
      return new Response(req.method === "HEAD" ? null : await fileAt(f.path).blob(), { status: f.status, headers });
    },
  });
}

async function rebuild(s: Site, outdir: string): Promise<void> {
  const buildEnv = devTurnstileBypassFromEnv(process.env)
    ? { ...process.env, TURNSTILE_SITE_KEY: "" }
    : process.env;
  const r = await buildSite(s, outdir, buildEnv);
  if (r.ok) console.log(`[sites] built ${s.domain}`);
  else console.error(`[sites] build FAILED for ${s.domain}\n  ${r.logs.join("\n  ")}`);
}

if (import.meta.main) {
  const mockUrl = process.env.MOCK_SERVICES_URL?.trim();
  if (mockUrl && (process.env.SIMULATION_MODE === "1" || process.env.NETWORK_EMULATE === "1")) {
    installTwinFetch({ mockBaseUrl: mockUrl, strict: true, guardNodeHttp: true, env: process.env });
  }
  const telemetrySinkUrl =
    process.env.TELEMETRY_SINK_URL?.trim() || (mockUrl ? `${mockUrl.replace(/\/+$/, "")}/telemetry-sink` : undefined);
  const apiOrigin = (process.env.PLATFORM_API_ORIGIN ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
  const wanted = process.argv.slice(2);
  const chosen = wanted.length ? wanted.map(findSite) : SITES;
  for (const s of chosen) {
    const outdir = join(APPS_DIR, s.domain, "dist");
    await rebuild(s, outdir);
    await serveSite(s, { port: s.port, apiOrigin, outdir, telemetrySinkUrl });
    console.log(`[sites] ${s.domain.padEnd(12)} http://127.0.0.1:${s.port}  (api -> ${apiOrigin})`);
  }
  // Rebuild on change. A change in the site app, the components, the design system or a skill
  // builds the app again and rebuilds every site; a change in a site's own files rebuilds that site.
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const schedule = (s: Site) => {
    clearTimeout(timers.get(s.domain));
    timers.set(s.domain, setTimeout(() => void rebuild(s, join(APPS_DIR, s.domain, "dist")), 120));
  };
  for (const s of chosen) watch(s.src, { recursive: true }, () => schedule(s));
  const repo = join(APPS_DIR, "..");
  for (const source of SITES) {
    watch(join(APPS_DIR, source.domain), (_event, file) => {
      if (!file || file === "SKILL.md") chosen.filter(s => s.app === "ntwrk" || s === source).forEach(schedule);
    });
  }
  const rebuildAll = () => {
    resetSiteApp();
    chosen.forEach(schedule);
  };
  for (const path of ["apps/site/src", "packages/ui/src", "packages/design-system/generated", "packages/core/src/generated"]) {
    watch(join(repo, path), { recursive: true }, rebuildAll);
  }
  // Watch the parent directory so replacing a file on save keeps subsequent edits visible.
  const sharedFiles = {
    "apps/site": ["index.html"],
    "packages/ui": ["styles.css", "select.css"],
    "packages/notify/src": ["links.ts", "reference.ts"],
  };
  for (const [path, names] of Object.entries(sharedFiles)) {
    watch(join(repo, path), (_event, file) => {
      if (!file || names.includes(file)) rebuildAll();
    });
  }
}
