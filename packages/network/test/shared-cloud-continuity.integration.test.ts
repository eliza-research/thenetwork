import { publicAppId } from "../../core/src/types.ts";
import { expect, test } from "vitest";
import { normalizeEdge } from "../../../deploy/backend/backend.ts";
import { Browser, newPhone, VERIFIER } from "../../../tests/e2e/harness.ts";
import { MINUTE, SimClock } from "../../core/src/clock.ts";
import { fetchWithHost } from "../../core/src/runtime/fetch.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { NETWORK_FRESH_PERSON_SITES, networkTarget } from "../../core/src/svc/network-delegation.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { PgOAuthStore } from "../../mcp/src/pg-store.ts";
import { pkceS256 } from "../../mcp/src/util.ts";
import { networkDelegationService, networkDelegationServiceRequest, type NetworkBridgeRow } from "../../mcp/test/fixtures/cloud-authorization-producer.ts";
import { stagingSiteOrigins, type AppId } from "../../platform/src/apps.ts";
import { signProxyHeaders } from "../../platform/src/proxy.ts";
import { tokenHash } from "../../platform/src/sessions.ts";
import { dropDb, emptyDb, pgAvailable } from "../../platform/test/pg.ts";
import { migrate } from "../../db/migrate.ts";
import { NetworkService } from "../service/service.ts";
import { createServiceMcp } from "../service/serve.ts";

test.skipIf(!pgAvailable)("signed iMessage, Cloud web sign-in and MCP keep the same durable Network membership", async () => {
  const app = "friendship";
  const url = await emptyDb("shared_cloud_continuity");
  const sql = new SQL({ url, max: 1 });
  const clock = new SimClock(Date.UTC(2026, 10, 30, 10));
  const phone = newPhone();
  const secret = "shared-cloud-turn-test-secret-20261130";
  const proxySecret = "shared-cloud-proxy-test-secret-20261130";
  const env = {
    PLATFORM_ENV: "staging",
    PLATFORM_HASH_KEY: "shared-cloud-phone-test-secret-20261130",
    PLATFORM_SESSION_SECRET: "shared-cloud-session-test-secret-20261130",
    PLATFORM_PROXY_SECRET: proxySecret,
    SERVICE_TURN_SECRET: secret,
    TURNSTILE_SITE_KEY: "synthetic-turnstile-site-key",
    TURNSTILE_SECRET_KEY: "synthetic-turnstile-secret-key",
    STAGING_SITE_ORIGINS: JSON.stringify(NETWORK_FRESH_PERSON_SITES),
    NETWORK_CLOUD_AUTH_MODE: "own-pages-fresh-person-v1",
    NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: "https://cloud.eliza.app",
    NETWORK_CLOUD_AUTH_API_ORIGIN: "https://api.eliza.app",
  };
  const origin = NETWORK_FRESH_PERSON_SITES[app];
  const resource = `${origin}/mcp/openai`;
  const host = new URL(origin).host;
  const cloudRows = new Map<string, NetworkBridgeRow>();
  const owner = {
    userId: "11111111-1111-4111-8111-111111111111",
    organizationId: "22222222-2222-4222-8222-222222222222",
    stewardUserId: "shared-cloud-fixture-owner",
    e164: phone,
    agentId: "personal:33333333-3333-4333-8333-333333333333",
    expiresAt: clock.now() + 30 * MINUTE,
  };
  let otpSends = 0;
  let liveOwner = owner;
  const cloud = networkDelegationService({
    secret,
    now: () => clock.now(),
    async verifyBearer(token) {
      if (token !== "verified-browser-fixture") return null;
      return { userId: owner.stewardUserId, issuedAt: Math.floor(clock.now() / 1000) - 10, expiration: Math.floor(clock.now() / 1000) + 1800 };
    },
    primaryOwner: async () => liveOwner,
    blockedByLogout: async () => false,
    async insert(row) { cloudRows.set(row.code_hash, row); },
    async claim(hash) {
      const row = cloudRows.get(hash);
      cloudRows.delete(hash);
      return row;
    },
  });
  const cloudFetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const raw = await req.text();
    const valid = await networkDelegationServiceRequest(req, secret, raw, clock.now());
    if (!valid) return Response.json({ ok: false }, { status: 403 });
    const body = JSON.parse(raw);
    if (req.url.endsWith("/exchange")) {
      const exchange = await cloud.exchange(body.target, body.code, body.codeVerifier);
      return Response.json(exchange ?? { ok: false }, { status: exchange ? 200 : 403 });
    }
    const identity = await cloud.validate(body.target, body.proof);
    return Response.json(identity ? { ok: true, identity } : { ok: false }, { status: identity ? 200 : 403 });
  }, { preconnect() {} });

  let service: NetworkService | undefined;
  let mcp: Awaited<ReturnType<typeof createServiceMcp>>;
  let server: Awaited<ReturnType<typeof serveHttp>> | undefined;
  try {
    await migrate(url, { lockTimeout: "5s" });
    await sql`update platform.settings set value='staging' where key='environment'`;
    service = new NetworkService({
      url, clock, env, instance: "shared-cloud-continuity", network: { seed: 1 }, photoStorage: null,
      networks: [{ id: "friendship:nyc", matchingEnabled: false }], log: () => {},
      publicApi: {
        cloudAuthFetch: cloudFetch,
        otp: { name: "forbidden-fixture", async send() { otpSends++; throw new Error("Cloud continuation must not send OTP"); } },
      },
    });
    await service.start();
    const network = service;
    mcp = await createServiceMcp(network, { env, proxySecret, databaseUrl: url, migrate: false, log: () => {} });
    expect(mcp?.store).toBeInstanceOf(PgOAuthStore);
    const origins = Object.entries(stagingSiteOrigins(env)) as [AppId, string][];
    const hostMap = Object.fromEntries(origins.map(([id, site]) => [new URL(site).host, id]));
    server = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname.startsWith("/internal/")) return network.fetch(req);
      const edge = await normalizeEdge(req, proxySecret, hostMap, clock.now());
      if (!edge.edge) return new Response(null, { status: 421 });
      return (await mcp?.fetch(edge.req)) ?? network.publicFetch(edge.req);
    } });
    const serviceAddress = server.url;
    const signed = async (path: string, id: string, input: TurnRequest | TurnReceiptRequest) => {
      const body = JSON.stringify(input);
      const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
      return await fetch(new URL(path, serviceAddress), { method: "POST", headers: { ...auth, "content-type": "application/json" }, body });
    };
    const text = async (messageId: string, message: string) => {
      const input: TurnRequest = { messageId, from: phone, text: message, channel: "blooio", transport: "imessage", to: null, app: publicAppId(app), receivedAt: clock.now() };
      const response = await signed(TURN_PATH, messageId, input);
      expect(response.status).toBe(200);
      return await response.json() as TurnResponse;
    };
    const collect = async (messageId: string) => {
      const response = await text(messageId, "HELP");
      if (response.outcome !== "handled") throw new Error(`Expected a collected HELP reply: ${response.outcome}`);
      const receipt: TurnReceiptRequest = {
        channel: "blooio", messageId, outcome: "accepted", replyIds: response.replyIds,
        providerMessageIds: response.replyIds.map((_, index) => `synthetic-${messageId}-${index}`), historyRecorded: true,
      };
      expect((await signed(TURN_RECEIPT_PATH, `${messageId}:receipt`, receipt)).status).toBe(200);
      return receipt;
    };
    const readThreadReplies = async (receipt: TurnReceiptRequest) => {
      const inboundId = `msg:blooio:${receipt.messageId}`;
      const rows = await sql<{ id: string; appId: string; memberId: string; status: string; body: string; ts: Date }[]>`
        select id, app_id as "appId", member_id as "memberId", status, body, ts
        from network.messages where inbound_id = ${inboundId} and direction = 'outbound' order by id
      `;
      expect(rows.map(row => row.id)).toEqual([...receipt.replyIds].sort());
      expect(rows.every(row => typeof row.body === "string" && row.body.trim().length > 0)).toBe(true);
      return rows;
    };
    const browser = new Browser();
    const request = async (path: string, input: RequestInit = {}, cookies: Browser | null = browser) => {
      const method = input.method ?? "GET";
      const proxy = await signProxyHeaders(proxySecret, { host, method, path, ip: "203.0.113.42", ts: Math.floor(clock.now() / 1000) });
      const headers = new Headers(input.headers);
      for (const [key, value] of Object.entries(proxy)) headers.set(key, value);
      headers.set("host", host);
      if (method === "POST") headers.set("origin", origin);
      if (cookies) headers.set("cookie", cookies.header());
      const response = await fetchWithHost(new URL(path, serviceAddress), { ...input, method, headers, redirect: "manual" });
      cookies?.take(response);
      return response;
    };
    const postJson = (path: string, value: unknown, extra?: Record<string, string>) => request(path, {
      method: "POST", headers: { ...extra, "content-type": "application/json" }, body: JSON.stringify(value),
    });
    const postForm = (path: string, fields: Record<string, string>) => request(path, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields),
    });

    expect(await text("shared-cloud-join-start", "friends.help")).toMatchObject({ outcome: "handled", reason: "onboarding_asked" });
    clock.advance(MINUTE);
    const joined = await text("shared-cloud-join-profile", "Mira, 29");
    expect(joined).toMatchObject({ outcome: "handled", reason: "joined" });
    const { memberId } = joined as Extract<TurnResponse, { outcome: "handled" }>;
    const person = await network.accounts.personFor(phone);
    if (!person) throw new Error("The signed enrollment did not create its fixture owner");
    const priorMember = await network.people.getMembership(person.id, app);
    expect(priorMember).toMatchObject({ state: "active", personId: person.id, memberId, firstName: "Mira" });
    if (!priorMember?.joinedAt) throw new Error("The signed enrollment did not store a join time");
    const oldReceipt = await collect("shared-cloud-old-help");
    const oldThread = await readThreadReplies(oldReceipt);
    expect(oldThread).toMatchObject(oldReceipt.replyIds.map(() => ({ appId: app, memberId, status: "sent" })));

    const redirect = "https://chatgpt.com/connector_platform/oauth_redirect";
    const registration = await postJson("/oauth/register", {
      client_name: "Fictional local connector", redirect_uris: [redirect], token_endpoint_auth_method: "none",
    });
    expect(registration.status).toBe(201);
    const { client_id: clientId } = await registration.json();
    const query = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirect, resource, state: "original-agent-state",
      code_challenge: await pkceS256(VERIFIER), code_challenge_method: "S256", scope: "apps:read membership:read profile:read",
    });
    const start = await request(`/oauth/authorize?${query}`);
    expect(start.status).toBe(302);
    const login = new URL(start.headers.get("location")!);
    const issued = await cloud.mint("verified-browser-fixture", networkTarget(app, "fresh-person-20261015"),
      login.searchParams.get("challenge"), login.searchParams.get("state"));
    if (!issued) throw new Error("The synthetic verified Cloud owner did not issue a delegation");
    const callback = new URL(issued.url);
    const returned = await request(callback.pathname + callback.search);
    expect(returned.status).toBe(303);
    const resume = new URL(returned.headers.get("location")!, origin);
    expect((await request(resume.pathname + resume.search, {}, null)).status).toBe(400);
    const consent = await request(resume.pathname + resume.search);
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("Allow this assistant?");
    expect(await sql`select id from oauth.grants`).toEqual([]);
    const approved = await postForm("/oauth/authorize/consent", { rid: resume.searchParams.get("rid")!, decision: "approve" });
    expect(approved.status).toBe(303);
    const callbackToClient = new URL(approved.headers.get("location")!);
    expect(callbackToClient.searchParams.get("state")).toBe("original-agent-state");
    const token = await postForm("/oauth/token", {
      grant_type: "authorization_code", client_id: clientId, redirect_uri: redirect, resource, code_verifier: VERIFIER,
      code: callbackToClient.searchParams.get("code")!,
    });
    expect(token.status).toBe(200);
    const { access_token: bearer } = await token.json();
    expect(await sql`select person_id, resource, cloud_authority is not null as cloud
      from oauth.grants`).toEqual([{ person_id: person.id, resource, cloud: true }]);
    const runTool = (name: string) => postJson("/mcp/openai", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} },
    }, { authorization: `Bearer ${bearer}` });
    const status = await runTool("check_status");
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ result: { structuredContent: { app, status: "active" } } });
    const profile = await runTool("read_profile");
    expect(profile.status).toBe(200);
    expect(await profile.json()).toMatchObject({ result: { structuredContent: { app, profile: { first_name: "Mira" } }, isError: false } });
    expect(await network.people.getMembership(person.id, app)).toMatchObject({ memberId });

    const web = new Browser();
    expect((await request("/api/me", {}, web)).status).toBe(401);
    const webStart = await request("/api/auth/cloud/start", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ returnPath: "/phone" }),
    }, web);
    expect(webStart.status).toBe(200);
    const { url: webLoginUrl } = await webStart.json();
    const webLogin = new URL(webLoginUrl);
    expect(webLogin.origin).toBe(env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN);
    const webHandoff = await cloud.mint("verified-browser-fixture", networkTarget(app, "fresh-person-20261015"),
      webLogin.searchParams.get("challenge"), webLogin.searchParams.get("state"));
    if (!webHandoff) throw new Error("The synthetic Cloud owner did not issue a browser delegation");
    const webCallback = new URL(webHandoff.url);
    const webReturn = await request(webCallback.pathname + webCallback.search, {}, web);
    expect(webReturn.status).toBe(303);
    expect(webReturn.headers.get("location")).toBe("/phone");
    const webToken = web.jar.get("__Host-sid");
    if (!webToken) throw new Error("The Friends browser callback did not set a session");
    const webSession = await network.people.getSession(tokenHash(webToken, env.PLATFORM_SESSION_SECRET));
    expect(webSession).toMatchObject({ app, personId: person.id, revokedAt: null });
    const webMe = await request("/api/me", {}, web);
    expect(webMe.status).toBe(200);
    expect(await webMe.json()).toMatchObject({
      app,
      membership: { state: "active", firstName: "Mira", joinedAt: new Date(priorMember.joinedAt).toISOString() },
    });
    expect(await network.people.getMembership(person.id, app)).toEqual(priorMember);

    clock.advance(MINUTE);
    const newReceipt = await collect("shared-cloud-new-help");
    const newThread = await readThreadReplies(newReceipt);
    expect(newThread).toMatchObject(newReceipt.replyIds.map(() => ({ appId: app, memberId, status: "sent" })));
    expect(await readThreadReplies(oldReceipt)).toEqual(oldThread);
    expect(await sql`select receipt from platform.inbound
      where id in ('msg:blooio:shared-cloud-old-help', 'msg:blooio:shared-cloud-new-help') order by id desc`)
      .toEqual([{ receipt: oldReceipt }, { receipt: newReceipt }]);
    liveOwner = { ...owner, agentId: "personal:44444444-4444-4444-8444-444444444444" };
    clock.advance(MINUTE);
    expect((await runTool("read_profile")).status).toBe(401);
    expect((await request("/api/me", {}, web)).status).toBe(401);
    expect(otpSends).toBe(0);
  } finally {
    await server?.stop(true);
    await service?.close();
    if (mcp?.store instanceof PgOAuthStore) await mcp.store.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
