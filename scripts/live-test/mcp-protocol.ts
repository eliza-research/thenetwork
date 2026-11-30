import { APP_IDS, stagingSiteOrigins, type AppId } from "../../packages/platform/src/apps.ts";
import type { ProbeHandler } from "./probes.ts";
import { hasNonLocalHostname, isProductionDomainUrl } from "./safety.ts";
import type { EnvMap } from "./types.ts";

const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const OUT_OF_SCOPE_CONTENT = /\b(?:slop|dating)\b/i;

type StagingSites =
  | { kind: "ready"; sites: readonly { app: AppId; origin: string }[] }
  | { kind: "blocked"; reason: string };

export function readMcpStagingSites(env: EnvMap): StagingSites {
  try {
    const origins = stagingSiteOrigins(env);
    const sites = APP_IDS.flatMap(app => {
      const origin = origins[app];
      return origin && !isProductionDomainUrl(origin) && hasNonLocalHostname(origin) ? [{ app, origin }] : [];
    });
    if (sites.length === APP_IDS.length) return { kind: "ready", sites };
  } catch (error) {
    return { kind: "blocked", reason: error instanceof Error ? error.message : "Invalid STAGING_SITE_ORIGINS" };
  }
  return { kind: "blocked", reason: "Set STAGING_SITE_ORIGINS to four distinct, non-production HTTPS site origins with non-local hostnames." };
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function advertises(values: unknown, required: string): boolean {
  return Array.isArray(values) && values.includes(required);
}

type ProtocolHttpResponse = { status: number; document: Record<string, unknown> };
type Check = { app: AppId; name: string; ok: boolean; status: number };

async function read(url: string, request: RequestInit = {}): Promise<ProtocolHttpResponse> {
  try {
    const response = await fetch(url, { ...request, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    const document = fields(await response.json().catch(() => undefined));
    return { status: response.status, document };
  } catch {
    return { status: 0, document: {} };
  }
}

function mcp(origin: string, path: string, method: string, params: Record<string, unknown> = {}, options?: {
  methodHeader?: string;
  nameHeader?: string;
}): Promise<ProtocolHttpResponse> {
  const headers: Record<string, string> = { ...MCP_HEADERS };
  if (method !== "initialize") {
    headers["mcp-protocol-version"] = MODERN_VERSION;
    headers["mcp-method"] = options?.methodHeader ?? method;
    if (typeof params.name === "string") headers["mcp-name"] = options?.nameHeader ?? params.name;
    params = { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "The Network live test", version: "1" },
    } };
  }
  return read(`${origin}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

function result(response: ProtocolHttpResponse): Record<string, unknown> {
  const { status, document } = response;
  return status === 200 && document.jsonrpc === "2.0" && document.id === 1 && !document.error
    ? fields(document.result) : {};
}

function headerMismatch(response: ProtocolHttpResponse): boolean {
  return response.status === 400 && response.document.jsonrpc === "2.0" && response.document.id === 1 &&
    fields(response.document.error).code === -32020;
}

async function checkSite(app: AppId, origin: string): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, response: ProtocolHttpResponse, ok: boolean) => checks.push({ app, name, ok, status: response.status });
  const protectedResource = await read(`${origin}/.well-known/oauth-protected-resource/mcp`);
  const { authorization_servers: authorities } = protectedResource.document;
  add("Protected resource metadata", protectedResource, protectedResource.status === 200 &&
    protectedResource.document.resource === `${origin}/mcp` && Array.isArray(authorities) &&
    authorities.length === 1 && authorities[0] === origin);
  if (protectedResource.status === 0) return checks;

  const auth = await read(`${origin}/.well-known/oauth-authorization-server`);
  const metadata = auth.document;
  add("OAuth issuer, DCR and public PKCE", auth, auth.status === 200 && metadata.issuer === origin &&
    metadata.authorization_endpoint === `${origin}/oauth/authorize` && metadata.token_endpoint === `${origin}/oauth/token` &&
    metadata.registration_endpoint === `${origin}/oauth/register` && advertises(metadata.response_types_supported, "code") &&
    advertises(metadata.grant_types_supported, "authorization_code") && advertises(metadata.code_challenge_methods_supported, "S256") &&
    advertises(metadata.token_endpoint_auth_methods_supported, "none"));

  const info = await mcp(origin, "/mcp", "tools/call", { name: "app_info", arguments: { app } });
  add("Public MCP tool returns the expected app", info, fields(result(info).structuredContent).id === app);

  const legacy = await mcp(origin, "/mcp", "initialize", {
    protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: "The Network live test", version: "1" },
  });
  const legacyResult = result(legacy);
  add("Legacy MCP initialization", legacy, legacyResult.protocolVersion === LEGACY_VERSION &&
    fields(legacyResult.serverInfo).name === "the-network");

  const modern = await mcp(origin, "/mcp", "server/discover");
  const discovery = result(modern);
  add("Modern MCP discovery", modern, discovery.resultType === "complete" &&
    advertises(discovery.supportedVersions, MODERN_VERSION) && advertises(discovery.supportedVersions, LEGACY_VERSION));

  const tooling = await mcp(origin, "/mcp", "tools/list");
  const { tools } = result(tooling);
  const toolNames = Array.isArray(tools) ? tools.map(tool => fields(tool).name) : [];
  add("Current connector tool list", tooling, ["app_info", "get_context", "read_profile"].every(tool => toolNames.includes(tool)));

  const wrongMethod = await mcp(origin, "/mcp", "server/discover", {}, { methodHeader: "tools/list" });
  add("Wrong Mcp-Method rejected", wrongMethod, headerMismatch(wrongMethod));
  const wrongName = await mcp(origin, "/mcp", "tools/call", { name: "app_info", arguments: { app } }, { nameHeader: "read_profile" });
  add("Wrong Mcp-Name rejected", wrongName, headerMismatch(wrongName));

  for (const method of ["GET", "DELETE"]) {
    const rejected = await read(`${origin}/mcp`, { method });
    add(`${method} /mcp rejected`, rejected, rejected.status === 405);
  }

  if (app !== "ntwrk") {
    for (const other of APP_IDS.filter(id => id !== app)) {
      const foreign = await mcp(origin, `/mcp/${other}`, "server/discover");
      add(`Foreign app /mcp/${other} rejected`, foreign, foreign.status === 404);
    }
  }
  if (app === "slop") {
    const openai = await mcp(origin, "/mcp/openai", "tools/call", { name: "app_info", arguments: {} });
    add("Slop site /mcp/openai rejected", openai, openai.status === 404);
  } else {
    const openai = await mcp(origin, "/mcp/openai", "server/discover");
    const { instructions } = result(openai);
    add("OpenAI instructions fit within 512 characters and exclude Slop and dating", openai,
      typeof instructions === "string" && instructions.length > 0 && instructions.length <= 512 &&
      !OUT_OF_SCOPE_CONTENT.test(instructions));
    const openAiInfo = await mcp(origin, "/mcp/openai", "tools/call", { name: "app_info", arguments: {} });
    const { apps } = fields(result(openAiInfo).structuredContent);
    add("OpenAI app info excludes Slop and dating", openAiInfo, Array.isArray(apps) &&
      apps.some(listed => fields(listed).id === app) && !OUT_OF_SCOPE_CONTENT.test(JSON.stringify(apps)));
  }
  return checks;
}

export const mcpProtocolMatrixProbe: ProbeHandler = async ctx => {
  const configuration = readMcpStagingSites(ctx.env);
  if (configuration.kind === "blocked") return { status: "blocked", summary: configuration.reason };

  const checks = (await Promise.all(configuration.sites.map(({ app, origin }) => checkSite(app, origin)))).flat();
  const failures = checks.filter(check => !check.ok);
  return {
    status: failures.length ? "failed" : "passed",
    summary: failures.length
      ? `MCP staging matrix failed ${failures.length}/${checks.length} checks: ${failures.map(failure => `${failure.app} ${failure.name} (${failure.status})`).join(", ")}`
      : `MCP staging matrix passed ${checks.length} checks on all four sites.`,
    needsScriptReview: failures.length > 0,
    details: { sites: configuration.sites, checks },
  };
};
