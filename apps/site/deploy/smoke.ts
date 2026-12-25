// Smoke check for one deployed site (or a local `wrangler dev`). Read-only GETs, no secrets.
//   node --import tsx apps/site/deploy/smoke.ts https://slop-date-site.example.workers.dev love   # static files
//   node --import tsx apps/site/deploy/smoke.ts https://ntwrk.party ntwrk --api                    # plus /api/app
// Exits 1 with one line per failed check. CI runs it after every deploy (deploy-sites.yml).

import { createHash } from "node:crypto";
import { retiredSettingsPaths } from "../../../packages/core/src/generated/sitePages.ts";
import { NETWORK_FRESH_PERSON_SITES } from "../../../packages/core/src/svc/network-delegation.ts";
import { DEFAULT_HOST_MAP, toAppId } from "../../../packages/platform/src/apps.ts";
import { brandFor } from "../../../packages/core/src/generated/brandIdentity.ts";
import { SITE_KEYS } from "./router.ts";

export interface Check { name: string; ok: boolean; detail: string }

export async function smoke(base: string, appId: string, opts: { api?: boolean; expectedAppDomain?: string; cloudAuth?: boolean; fetchFn?: typeof fetch } = {}): Promise<Check[]> {
  const f = opts.fetchFn ?? fetch;
  const app = toAppId(appId);
  if (!app) throw new Error(`unknown app ${appId}`);
  let parsedBase: URL;
  try {
    parsedBase = new URL(base.trim());
  } catch {
    throw new Error(`invalid base URL: ${base}`);
  }
  const cleanOrigin =
    (parsedBase.protocol === "https:" || parsedBase.protocol === "http:")
    && !parsedBase.username
    && !parsedBase.password
    && (parsedBase.pathname === "/" || parsedBase.pathname === "")
    && !parsedBase.search
    && !parsedBase.hash;
  const origin = parsedBase.origin;
  if (opts.cloudAuth && (!cleanOrigin || origin !== NETWORK_FRESH_PERSON_SITES[app])) {
    return [{ name: "Cloud auth smoke uses this app's fresh-person Pages origin", ok: false, detail: `expected ${NETWORK_FRESH_PERSON_SITES[app]}` }];
  }
  if (!cleanOrigin) {
    throw new Error(`base URL must be an http(s) origin without path, query, hash, or credentials: ${base}`);
  }
  const skill = brandFor(SITE_KEYS[app]).skillName;
  const production = Object.hasOwn(DEFAULT_HOST_MAP, parsedBase.hostname) && DEFAULT_HOST_MAP[parsedBase.hostname] === app;
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail = "") => checks.push({ name, ok, detail });
  const get = async (path: string) => {
    try {
      const res = await f(origin + path, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
      const bytes = Buffer.from(await res.arrayBuffer());
      return { res, bytes, body: bytes.toString("utf8") };
    } catch (e) {
      return { res: undefined, body: String(e) };
    }
  };

  const home = await get("/");
  add("GET / is 200 HTML", home.res?.status === 200 && /text\/html/.test(home.res.headers.get("content-type") ?? ""), String(home.res?.status));
  const csp = home.res?.headers.get("content-security-policy");
  const frameAncestors = csp?.split(/[;,]/)
    .map(directive => directive.trim()).filter(directive => /^frame-ancestors(?:\s|$)/i.test(directive));
  const hsts = home.res?.headers.get("strict-transport-security");
  const frameOptions = home.res?.headers.get("x-frame-options");
  const contentTypeOptions = home.res?.headers.get("x-content-type-options");
  add("/ has the security headers",
    frameAncestors?.length === 1 && frameAncestors[0] === "frame-ancestors 'none'" && hsts === "max-age=31536000; includeSubDomains"
      && frameOptions === "DENY" && contentTypeOptions === "nosniff",
    `CSP: ${csp ?? "missing"}, HSTS: ${hsts ?? "missing"}, XFO: ${frameOptions ?? "missing"}, nosniff: ${contentTypeOptions ?? "missing"}`);

  const md = await get("/SKILL.md");
  add("GET /SKILL.md is 200 markdown", md.res?.status === 200 && /markdown|text\/plain/.test(md.res.headers.get("content-type") ?? ""), `${md.res?.status} ${md.res?.headers.get("content-type")}`);
  add("/SKILL.md names this site's skill", md.body.includes(`name: ${skill}\n`) && !md.body.includes("{{"), md.body.slice(0, 60));

  const idx = await get("/.well-known/agent-skills/index.json");
  let listing: { name: string; digest?: unknown } | undefined;
  try {
    const index: unknown = JSON.parse(idx.body);
    if (index && typeof index === "object" && !Array.isArray(index) && Object.hasOwn(index, "skills") && Array.isArray((index as { skills?: unknown }).skills)) {
      listing = (index as { skills: unknown[] }).skills.find((entry: unknown): entry is { name: string; digest?: unknown } =>
        !!entry && typeof entry === "object" && !Array.isArray(entry) && Object.hasOwn(entry, "name") && (entry as { name?: unknown }).name === skill);
    }
  } catch {
    listing = undefined;
  }
  add("skills index lists this skill", idx.res?.status === 200 && listing !== undefined, String(idx.res?.status));
  const digest = md.bytes && `sha256:${createHash("sha256").update(md.bytes).digest("hex")}`;
  add("skills index digest matches /SKILL.md",
    idx.res?.status === 200 && md.res?.status === 200 && digest !== undefined && listing?.digest === digest);
  const canonical = await get(`/.well-known/agent-skills/${skill}/SKILL.md`);
  add("/SKILL.md equals the canonical copy",
    canonical.res?.status === 200 && md.bytes !== undefined && canonical.bytes?.equals(md.bytes) === true,
    String(canonical.res?.status));

  for (const p of ["/privacy", "/terms"]) {
    const r = await get(p);
    add(`GET ${p} is 200`, r.res?.status === 200, String(r.res?.status));
    if (p === "/terms" && production) {
      add("/terms has no draft markers", r.res?.status === 200 && !/\bDraft\b/.test(r.body) && !/Not yet in effect/i.test(r.body));
    }
  }
  const join = await get("/join");
  if (app !== "career") {
    // Agent-only sites retire signup pages to their own home, exactly as router.ts does.
    add("GET /join redirects to this site home", join.res?.status === 302 && join.res.headers.get("location") === "/", `${join.res?.status} ${join.res?.headers.get("location")}`);
  } else {
    add("GET /join is 200", join.res?.status === 200, String(join.res?.status));
  }
  for (const path of retiredSettingsPaths) {
    const retired = await get(path);
    add(`GET ${path} is 404`, retired.res?.status === 404, String(retired.res?.status));
  }
  const missing = await get("/no-such-page-smoke");
  add("an unknown page is 404", missing.res?.status === 404, String(missing.res?.status));

  if (opts.api || opts.cloudAuth) {
    const a = await get("/api/app");
    let identity: unknown;
    try {
      identity = JSON.parse(a.body);
    } catch {
      identity = undefined;
    }
    const expectedDomain = opts.cloudAuth ? parsedBase.host : opts.expectedAppDomain;
    const identityObj = identity && typeof identity === "object" && !Array.isArray(identity) ? identity as Record<string, unknown> : undefined;
    const matches = !!identityObj && Object.hasOwn(identityObj, "id") && toAppId(identityObj.id) === app &&
      (expectedDomain === undefined || (Object.hasOwn(identityObj, "domain") && identityObj.domain === expectedDomain));
    add("GET /api/app answers JSON for this app", a.res?.status === 200 && matches, `${a.res?.status} ${a.body.slice(0, 120)}`);
    if (opts.cloudAuth) {
      const auth = await get("/api/auth/mode");
      let response: unknown;
      try {
        response = JSON.parse(auth.body);
      } catch {
        response = undefined;
      }
      const mode = response && typeof response === "object" && !Array.isArray(response) && Object.hasOwn(response, "mode")
        ? (response as { mode?: unknown }).mode
        : undefined;
      const label = mode === "cloud" || mode === "otp" ? mode : "unknown";
      const jsonType = auth.res?.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
      add("GET /api/auth/mode answers Cloud", auth.res?.status === 200 && jsonType && mode === "cloud", `${auth.res?.status ?? "no response"}, mode=${label}`);
      const appBuild = a.res?.headers.get("x-network-build");
      const authBuild = auth.res?.headers.get("x-network-build");
      const buildMatches = !!appBuild && appBuild === authBuild;
      add("Cloud auth and app identity use the same backend build", buildMatches,
        buildMatches ? "" : !appBuild || !authBuild ? "missing build header" : "build headers differ");
    }
  }
  return checks;
}

if (import.meta.main) {
  const [base, app, ...rest] = process.argv.slice(2);
  if (!base || !app) {
    console.error("usage: node --import tsx apps/site/deploy/smoke.ts <origin> <ntwrk|love|career|friendship> [--api] [--cloud-auth]");
    process.exit(2);
  }
  const checks = await smoke(base, app, { api: rest.includes("--api"), cloudAuth: rest.includes("--cloud-auth") });
  for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : `  (${c.detail})`}`);
  process.exit(checks.every((c) => c.ok) ? 0 : 1);
}
