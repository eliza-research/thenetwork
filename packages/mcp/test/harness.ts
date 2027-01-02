// The real platform (people store, OTP service, accounts, sessions) with a fake OTP provider that
// keeps the codes it would have texted. No network, no real phone numbers (555-01xx only).
import { Accounts, APPS, type AppInfo, createPublicApi, MemoryPeopleStore, type OtpProvider, OtpService, SessionService } from "@thenetwork/platform";
import { createMcpHandler, type McpHandlerOptions } from "../src/handler.ts";
import { platformHooks, type PlatformParts } from "../src/hooks.ts";
import type { McpAppId } from "../src/apps.ts";
import { MemoryOAuthStore, type OAuthStore } from "../src/store.ts";
import { pkceS256 } from "../src/util.ts";

export class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly sent: Array<{ e164: string; app: string; code: string }> = [];
  async send(e164: string, app: AppInfo) {
    const code = String(100000 + this.sent.length * 7919).slice(0, 6);
    this.sent.push({ e164, app: app.id, code });
    return { code };
  }
  last(e164: string) { return [...this.sent].reverse().find(s => s.e164 === e164)?.code; }
}

export const PHONE_A = "+12125550142";
export const PHONE_B = "+12125550143";
export const HASH_KEY = "test-hash-key";

export function setup(o: Partial<McpHandlerOptions> & { store?: OAuthStore; submitProfile?: PlatformParts["submitProfile"]; setAvailability?: PlatformParts["setAvailability"]; setRedLines?: PlatformParts["setRedLines"]; googleConnection?: PlatformParts["googleConnection"]; updates?: PlatformParts["updates"]; assistantLinked?: PlatformParts["assistantLinked"]; authenticatedSiteSession?: PlatformParts["authenticatedSiteSession"]; photoHoldings?: PlatformParts["photoHoldings"]; photoRequest?: PlatformParts["photoRequest"]; minorNotice?: PlatformParts["minorNotice"]; lookingFor?: PlatformParts["lookingFor"]; changeLookingFor?: PlatformParts["changeLookingFor"]; memberHeld?: PlatformParts["memberHeld"]; productionSessionCookies?: boolean } = {}) {
  const clock = { t: Date.UTC(2026, 9, 8, 12, 0, 0) };
  const now = () => clock.t;
  const people = new MemoryPeopleStore();
  const provider = new FakeOtp();
  const sessionSecret = "test-session-secret";
  const productionApi = o.productionSessionCookies ? createPublicApi({
    env: { PLATFORM_ENV: "production" }, store: people, otp: provider, turnstile: { verify: async () => true },
    hashKey: HASH_KEY, sessionSecret, now,
  }) : undefined;
  const otp = productionApi?.otp ?? new OtpService(people, provider, { hashKey: HASH_KEY, now });
  const appOf = (id: McpAppId) => (APPS as Record<string, AppInfo | undefined>)[id];
  const accounts = productionApi?.accounts ?? new Accounts(people, { hashKey: HASH_KEY, now, apps: id => (APPS as Record<string, AppInfo>)[id]! });
  const sessions = productionApi?.sessions ?? new SessionService(people, { secret: sessionSecret, phoneHash: e164 => accounts.phoneHash(e164), now });
  const logs: string[] = [];
  const store = o.store ?? new MemoryOAuthStore();
  const handler = createMcpHandler({
    platform: platformHooks({ store: people, otp, accounts, sessions, app: appOf, cookieName: productionApi ? undefined : id => `sid_${id}`, ...(o.submitProfile ? { submitProfile: o.submitProfile } : {}), ...(o.setAvailability ? { setAvailability: o.setAvailability } : {}), ...(o.setRedLines ? { setRedLines: o.setRedLines } : {}), ...(o.googleConnection ? { googleConnection: o.googleConnection } : {}), ...(o.updates ? { updates: o.updates } : {}), ...(o.assistantLinked ? { assistantLinked: o.assistantLinked } : {}), ...(o.photoHoldings ? { photoHoldings: o.photoHoldings } : {}), ...(o.photoRequest ? { photoRequest: o.photoRequest } : {}), ...(o.minorNotice ? { minorNotice: o.minorNotice } : {}), ...(o.lookingFor ? { lookingFor: o.lookingFor } : {}), ...(o.changeLookingFor ? { changeLookingFor: o.changeLookingFor } : {}), ...(o.memberHeld ? { memberHeld: o.memberHeld } : {}), authenticatedSiteSession: o.authenticatedSiteSession ?? productionApi?.authenticatedSiteSession }),
    store, now, minOtpStartMs: 0, log: s => logs.push(s), ...o,
  });
  accounts.setAgeRecordedListener(phoneKey => handler.discardAgeRefusedSignupDrafts(phoneKey));
  const fetch = async (req: Request) => (await handler.fetch(req)) ?? new Response("not mine", { status: 418 });
  return { clock, people, provider, otp, accounts, sessions, handler, store, fetch, logs };
}
export type Env = ReturnType<typeof setup>;

export const origin = (domain: string) => `https://${domain}`;

let seq = 0;
export async function addMember(env: Env, e164: string, memberships: Array<{ app: string; state: "active" | "paused" | "invited" | "onboarding" | "restricted" }>, age = 30) {
  const id = `person_${e164.slice(-4)}_${++seq}`;
  await env.people.createPerson({ id, e164, method: "otp_sms", at: env.clock.t, lowestAge: age, phoneHash: env.accounts.phoneHash(e164) });
  for (const m of memberships) {
    await env.people.putMembership({ app: m.app as never, personId: id, memberId: `${m.app}_${id}`, state: m.state, review: null, firstName: "Rae", profile: {}, joinedAt: env.clock.t, leftAt: null });
  }
  return id;
}

export async function register(env: Env, domain: string, body: Record<string, unknown> = {}) {
  const res = await env.fetch(new Request(`${origin(domain)}/oauth/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test Assistant", redirect_uris: ["https://client.example/callback"], token_endpoint_auth_method: "none", ...body }),
  }));
  return { res, body: (await res.json()) as Record<string, any> };
}

export const VERIFIER = "v".repeat(20) + "-._~" + "A1b2C3d4e5F6g7H8i9J0k";
export const CHALLENGE = pkceS256(VERIFIER);

const ridOf = (html: string) => /name="rid" value="([^"]+)"/.exec(html)?.[1];

export function pendingAuthorizationCookie(response: Response): string | undefined {
  return response.headers.getSetCookie().map(header => header.split(";")[0]!)
    .find(pair => /^(?:__Host-)?mcp_auth(?:_[a-z]+)?=.+$/.test(pair));
}

export interface FlowOpts { scope?: string; redirectUri?: string; omitRedirectUri?: boolean; verifier?: string; resource?: string; state?: string; extraQuery?: Record<string, string>; deny?: boolean; cookie?: string }

/** The browser part: confirm the phone if needed, then explicitly approve this client. */
export async function browserFlow(env: Env, domain: string, clientId: string, phone: string, f: FlowOpts = {}) {
  const q = new URLSearchParams({
    response_type: "code", client_id: clientId, ...(f.omitRedirectUri ? {} : { redirect_uri: f.redirectUri ?? "https://client.example/callback" }),
    code_challenge: pkceS256(f.verifier ?? VERIFIER), code_challenge_method: "S256", state: f.state ?? "st-1",
    ...(f.scope !== undefined ? { scope: f.scope } : {}), ...(f.resource ? { resource: f.resource } : {}), ...f.extraQuery,
  });
  const start = await env.fetch(new Request(`${origin(domain)}/oauth/authorize?${q}`, { headers: f.cookie ? { cookie: f.cookie } : {} }));
  let html = await start.text();
  if (start.headers.has("location")) return { start, html, location: start.headers.get("location"), status: start.status, siteCookie: start.headers.get("set-cookie") };
  const browser = pendingAuthorizationCookie(start);
  const rid = ridOf(html);
  if (!rid || !browser) return { start, html, location: null as string | null };
  let cookie = [browser, f.cookie].filter(Boolean).join("; ");
  const acceptCookies = (response: Response) => {
    const values = new Map(cookie.split("; ").filter(Boolean).map(p => { const at = p.indexOf("="); return [p.slice(0, at), p.slice(at + 1)]; }));
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0]!; const at = pair.indexOf("=");
      if (pair.slice(at + 1)) values.set(pair.slice(0, at), pair.slice(at + 1)); else values.delete(pair.slice(0, at));
    }
    cookie = [...values].map(([name, value]) => `${name}=${value}`).join("; ");
  };
  acceptCookies(start);
  const post = (path: string, form: Record<string, string>) => env.fetch(new Request(`${origin(domain)}${path}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: origin(domain) }, body: new URLSearchParams({ rid, ...form }).toString(),
  }));
  if (f.deny) {
    const done = await post("/oauth/authorize/cancel", {});
    return { start, html, location: done.headers.get("location"), status: done.status, siteCookie: null };
  }
  const siteCookies = [...start.headers.getSetCookie()];
  if (!html.includes('action="/oauth/authorize/consent"')) {
    env.clock.t += 31_000;
    const p = await post("/oauth/authorize/phone", { phone });
    if (p.status !== 200) return { start, html: await p.text(), location: null };
    const verified = await post("/oauth/authorize/code", { code: env.provider.last(phone) ?? "000000" });
    html = await verified.text();
    siteCookies.push(...verified.headers.getSetCookie());
    acceptCookies(verified);
    if (verified.status !== 200) return { start, html, location: verified.headers.get("location"), status: verified.status, siteCookie: siteCookies.join(", ") };
  }
  const done = await post("/oauth/authorize/consent", { decision: "approve" });
  siteCookies.push(...done.headers.getSetCookie());
  return { start, html: await done.text(), location: done.headers.get("location"), status: done.status, siteCookie: siteCookies.join(", ") };
}

export async function tokenRequest(env: Env, domain: string, form: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await env.fetch(new Request(`${origin(domain)}/oauth/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form).toString(),
  }));
  return { res, body: (await res.json()) as Record<string, any> };
}

/** Register, sign in and exchange the code: an access and a refresh token. */
export async function connect(env: Env, domain: string, phone: string, f: FlowOpts & { register?: Record<string, unknown> } = {}) {
  const reg = await register(env, domain, f.register);
  const flow = await browserFlow(env, domain, reg.body.client_id, phone, f);
  const code = flow.location ? new URL(flow.location).searchParams.get("code") : null;
  if (!code) throw new Error(`no code: ${flow.html.slice(0, 300)}`);
  const tok = await tokenRequest(env, domain, {
    grant_type: "authorization_code", code, redirect_uri: f.redirectUri ?? "https://client.example/callback", client_id: reg.body.client_id, code_verifier: f.verifier ?? VERIFIER,
    ...(f.resource ? { resource: f.resource } : {}),
  });
  return { client: reg.body, flow, code, token: tok.body, tokenRes: tok.res };
}

export const MODERN = "2026-07-28";

/** One MCP request over Streamable HTTP. modern: 2026-07-28 headers and _meta; legacy: plain JSON-RPC. */
export async function rpc(env: Env, url: string, method: string, params: Record<string, unknown> = {}, o: { token?: string; modern?: boolean; headers?: Record<string, string>; id?: number | null } = {}) {
  const modern = o.modern ?? true;
  const body: Record<string, unknown> = { jsonrpc: "2.0", method, params: modern ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } } } : params };
  if (o.id !== null) body.id = o.id ?? 1;
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (modern) {
    headers["mcp-protocol-version"] = MODERN;
    headers["mcp-method"] = method;
    if (method === "tools/call") headers["mcp-name"] = String(params.name);
  }
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  const res = await env.fetch(new Request(url, { method: "POST", headers: { ...headers, ...o.headers }, body: JSON.stringify(body) }));
  const text = await res.text();
  return { res, text, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}

export const call = (env: Env, url: string, name: string, args: Record<string, unknown> = {}, o: { token?: string; modern?: boolean } = {}) =>
  rpc(env, url, "tools/call", { name, arguments: args }, o);
