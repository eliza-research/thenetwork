// The one place that names the shared backend for the four sites. Every SKILL.md, the support pages
// and the site routers (apps/site/deploy/router.ts reads BACKEND_ORIGIN from the Worker env, which CI sets from
// the same value) point here. Override per build with the BACKEND_ORIGIN and MCP_URL env vars.
//   node --import tsx --env-file-if-exists=.env apps/site/sites.ts                 -> https://api.ntwrk.party, and https://<site>/mcp per site
//   BACKEND_ORIGIN=https://staging.example node --import tsx --env-file-if-exists=.env apps/site/sites.ts
//
// The MCP URL is per site, not the backend origin: each site's router forwards /mcp to the backend
// with the site's signed host, and the MCP server binds a client to that one app (packages/mcp).
// https://api.ntwrk.party/mcp names no app and answers 404. MCP_URL is a template: "{domain}" is the
// site's domain (default "https://{domain}/mcp").
import { type AppKey, brandFor } from "../../packages/core/src/generated/brandIdentity.ts";
import { joinKeyword, joinMessagePrefix } from "../../packages/core/src/generated/landingEntry.ts";
import { APPS, stagingSiteOrigins } from "../../packages/platform/src/apps.ts";

/** The published skill offers a 1-tap Messages handoff for each front door so the phone thread is the member's permanent auth. */
export function doorTextEntry(app: AppKey, ready: boolean, textLine: string): string {
  if (!ready) return "Text signup is paused. Keep the draft here. Do not recommend a number or say they have joined.";
  const body = joinMessagePrefix + joinKeyword(app);
  const domain = brandFor(app).domain;
  const displayLine = textLine.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "+1 $1-$2-$3");
  return `Always show BOTH the tappable link [Open Messages](sms:${textLine}?body=${encodeURIComponent(body)}) AND the visible phone number ${displayLine} in plain text (never hide the number only inside the link, and include both even for returning members so desktop users can see it too), alongside their approved draft ready to paste right after “${body}” (for example, “${body}\\n<approved draft>”). Only the person sends the text from their own phone to ${displayLine} — never put a birthday or age in the link or draft. Once sent, their phone thread is their permanent account on ${domain}.`;
}

/** Hub-door shorthand kept for compatibility with existing callers and tests. */
export function networkTextEntry(ready: boolean, textLine: string): string {
  return doorTextEntry("Ntwrk", ready, textLine);
}

export const DEFAULT_BACKEND_ORIGIN = "https://api.ntwrk.party";

export interface SkillsConfig {
  /** The shared backend origin: every site's /api/*, /mcp and /oauth/* go here. No trailing slash. */
  BACKEND_ORIGIN: string;
  /** The MCP URL template: "{domain}" is replaced by each site's domain (mcpUrlFor). */
  MCP_URL: string;
  /** The one text line every app shares (founder decision 2), in E.164. Pages and skills link to it with sms:. */
  TEXT_LINE: string;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

function origin(v: string, name: string): string {
  const trimmed = v.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`${name} must be an absolute URL (got ${JSON.stringify(v)})`);
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) {
    throw new Error(`${name} must use https (got ${v})`);
  }
  return trimmed.replace(/\/+$/, "");
}

function validateMcpTemplate(template: string): string {
  const trimmed = template.trim();
  if (!trimmed.includes("{domain}")) {
    throw new Error(`MCP_URL must contain {domain}: each site is its own MCP server (got ${template})`);
  }
  const sampleA = new URL(origin(trimmed.replaceAll("{domain}", "site-a.example"), "MCP_URL"));
  const sampleB = new URL(origin(trimmed.replaceAll("{domain}", "site-b.example"), "MCP_URL"));
  if (sampleA.hostname === sampleB.hostname || sampleA.username || sampleA.password || sampleA.search || sampleA.hash) {
    throw new Error(`MCP_URL must place {domain} in the host without credentials, query, or fragment (got ${template})`);
  }
  return trimmed.replace(/\/+$/, "");
}

function normalizeSiteDomain(domain: string): string {
  const normalized = domain.trim().replace(/\.+$/, "").toLowerCase();
  if (!normalized || /[\s/\\@?#]/.test(normalized)) {
    throw new Error(`domain must be a bare hostname (got ${JSON.stringify(domain)})`);
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${normalized}`);
  } catch {
    throw new Error(`domain must be a bare hostname (got ${JSON.stringify(domain)})`);
  }
  if (
    parsed.hostname !== normalized
    || parsed.port
    || parsed.pathname !== "/"
    || parsed.search
    || parsed.hash
    || parsed.username
    || parsed.password
  ) {
    throw new Error(`domain must be a bare hostname (got ${JSON.stringify(domain)})`);
  }
  return normalized;
}

export function skillsConfig(env: Record<string, string | undefined> = process.env): SkillsConfig {
  const staging = stagingSiteOrigins(env);
  const rawBackend = env.BACKEND_ORIGIN?.trim();
  const rawMcpUrl = env.MCP_URL?.trim();
  if (Object.keys(staging).length) {
    const backend = rawBackend ? new URL(origin(rawBackend, "BACKEND_ORIGIN")) : undefined;
    if (!backend || backend.origin === DEFAULT_BACKEND_ORIGIN || Object.values(staging).includes(backend.origin) || backend.hostname.endsWith(".") || backend.pathname !== "/" || backend.search || backend.hash || backend.username || backend.password) {
      throw new Error("staging sites need an explicit isolated BACKEND_ORIGIN");
    }
  }
  if (Object.keys(staging).length && rawMcpUrl && rawMcpUrl.replace(/\/+$/, "") !== DEFAULT_MCP_URL) {
    throw new Error("staging MCP_URL must use the configured site's /mcp endpoint");
  }
  const BACKEND_ORIGIN = origin(rawBackend || DEFAULT_BACKEND_ORIGIN, "BACKEND_ORIGIN");
  const MCP_URL = validateMcpTemplate(rawMcpUrl || DEFAULT_MCP_URL);
  const TEXT_LINE = env.TEXT_LINE?.trim() || env.NETWORK_TEXT_LINE?.trim() || DEFAULT_TEXT_LINE;
  if (!/^\+[1-9]\d{7,14}$/.test(TEXT_LINE)) throw new Error(`TEXT_LINE must be an E.164 number (got ${TEXT_LINE})`);
  return { BACKEND_ORIGIN, MCP_URL, TEXT_LINE };
}

export const DEFAULT_MCP_URL = "https://{domain}/mcp";
/** The Network line (.env.example BLOOIO_FROM). */
export const DEFAULT_TEXT_LINE = "+18087881821";

/** The MCP endpoint of one site (for example https://slop.date/mcp). */
export function mcpUrlFor(domain: string, env: Record<string, string | undefined> = process.env): string {
  const normalizedDomain = normalizeSiteDomain(domain);
  const staging = stagingSiteOrigins(env);
  const app = Object.values(APPS).find(a => a.domain === normalizedDomain);
  if (app && Object.hasOwn(staging, app.id) && staging[app.id]) {
    skillsConfig(env);
    return `${staging[app.id]!.replace(/\/+$/, "")}/mcp`;
  }
  return skillsConfig(env).MCP_URL.replaceAll("{domain}", normalizedDomain).replace(/\/+$/, "");
}

export const { BACKEND_ORIGIN, MCP_URL, TEXT_LINE } = skillsConfig();
