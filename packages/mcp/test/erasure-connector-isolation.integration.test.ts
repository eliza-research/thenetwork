// Live loopback TCP HTTP + Postgres 16 account-erasure & app-leave connector isolation tests.
import { fetchWithHost } from "../../core/src/runtime/fetch.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS, type AppInfo, createPublicApi, PgPeopleStore } from "../../platform/src/index.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { defaultApps, defaultHostMap, devHostMap, isMcpAppId, type McpApp, type McpAppId } from "../src/apps.ts";
import { createMcpHandler } from "../src/handler.ts";
import { platformHooks } from "../src/hooks.ts";
import { forgetUnboundPhoneConnectorData, PgOAuthStore } from "../src/pg-store.ts";
import { FINISH_SIGNUP_REDIRECT_URI, MemoryOAuthStore, type AuthRequest, type Grant } from "../src/store.ts";
import { pkceS256 } from "../src/util.ts";
import { FakeOtp, MODERN, pendingAuthorizationCookie, VERIFIER } from "./harness.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

const HASH_KEY = "erasure-connector-isolation-hash-key-012345";
const SESSION_SECRET = "erasure-connector-isolation-session-secret-012345";

function ridOf(html: string): string | undefined {
  return /name="rid" value="([^"]+)"/.exec(html)?.[1];
}

function mergeCookies(existing: string, setCookies: readonly string[]): string {
  const jar = new Map<string, string>();
  for (const part of existing.split("; ").filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0) jar.set(part.slice(0, eq), part.slice(eq + 1));
  }
  for (const raw of setCookies) {
    const pair = raw.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (val) jar.set(name, val);
    else jar.delete(name);
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe.skipIf(!pgAvailable)("Account erasure and app-leave MCP connector isolation (HTTP + Postgres 16)", () => {
  let dbUrl = "";
  let sql: SQL;
  let people: PgPeopleStore;
  let oauth: PgOAuthStore;
  let phoneHashOf: (e164: string) => string;
  let server: HttpServer;
  let baseUrl = "";
  let now = Date.UTC(2026, 11, 7, 12, 0, 0);
  const otp = new FakeOtp();

  const hostForApp: Record<McpAppId, string> = {
    ntwrk: "localhost:5101",
    love: "localhost:5102",
    career: "localhost:5103",
    friendship: "localhost:5104",
  };

  async function http(
    app: McpAppId,
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      cookie?: string;
    } = {},
  ): Promise<Response> {
    const host = hostForApp[app];
    const headers: Record<string, string> = {
      host,
      ...(init.headers ?? {}),
      ...(init.cookie ? { cookie: init.cookie } : {}),
    };
    return fetchWithHost(`${baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body,
      redirect: "manual",
    });
  }

  async function apiJson(
    app: McpAppId,
    method: string,
    path: string,
    body?: unknown,
    cookie?: string,
  ): Promise<{ status: number; json: Record<string, unknown>; cookie: string }> {
    const res = await http(app, path, {
      method,
      cookie,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const nextCookie = mergeCookies(cookie ?? "", res.headers.getSetCookie());
    const parsed = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json: parsed, cookie: nextCookie };
  }

  async function signInAndJoinSite(app: McpAppId, phone: string, firstName: string, age = 29): Promise<string> {
    now += 61_000;
    expect((await apiJson(app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    const code = otp.last(phone);
    expect(code).toBeDefined();
    const verified = await apiJson(app, "POST", "/api/auth/otp/verify", { phone, code });
    expect(verified.status).toBe(200);
    const appInfo = APPS[app];
    const joined = await apiJson(
      app,
      "POST",
      "/api/join",
      {
        firstName,
        age,
        homeCity: "nyc",
        consent: { sms: true, wording: appInfo.consent.text },
      },
      verified.cookie,
    );
    expect(joined.status).toBe(200);
    return joined.cookie;
  }

  async function signInSiteOnly(app: McpAppId, phone: string): Promise<string> {
    now += 61_000;
    expect((await apiJson(app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    const code = otp.last(phone);
    expect(code).toBeDefined();
    const verified = await apiJson(app, "POST", "/api/auth/otp/verify", { phone, code });
    expect(verified.status).toBe(200);
    return verified.cookie;
  }

  async function connectMcpOverHttp(app: McpAppId, phone: string): Promise<{ clientId: string; accessToken: string; refreshToken: string }> {
    const host = hostForApp[app];
    const regRes = await http(app, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Loopback MCP Test Client",
        redirect_uris: ["https://client.example/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(regRes.status).toBe(201);
    const client = (await regRes.json()) as { client_id: string };

    const authQuery = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://client.example/callback",
      code_challenge: pkceS256(VERIFIER),
      code_challenge_method: "S256",
      state: "st-http",
      scope: "membership:read profile:write",
    });
    const start = await http(app, `/oauth/authorize?${authQuery.toString()}`);
    expect(start.status).toBe(200);
    const startHtml = await start.text();
    const rid = ridOf(startHtml);
    const browserCookie = pendingAuthorizationCookie(start);
    expect(rid).toBeDefined();
    expect(browserCookie).toBeDefined();

    let cookie = mergeCookies("", start.headers.getSetCookie());
    now += 31_000;
    const phoneRes = await http(app, "/oauth/authorize/phone", {
      method: "POST",
      cookie,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: `http://${host}`,
      },
      body: new URLSearchParams({ rid: rid!, phone }).toString(),
    });
    expect(phoneRes.status).toBe(200);
    cookie = mergeCookies(cookie, phoneRes.headers.getSetCookie());

    const codeRes = await http(app, "/oauth/authorize/code", {
      method: "POST",
      cookie,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: `http://${host}`,
      },
      body: new URLSearchParams({ rid: rid!, code: otp.last(phone)! }).toString(),
    });
    expect(codeRes.status).toBe(200);
    cookie = mergeCookies(cookie, codeRes.headers.getSetCookie());

    const consentRes = await http(app, "/oauth/authorize/consent", {
      method: "POST",
      cookie,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: `http://${host}`,
      },
      body: new URLSearchParams({ rid: rid!, decision: "approve" }).toString(),
    });
    expect(consentRes.status).toBe(303);
    const location = consentRes.headers.get("location") ?? "";
    const authCode = new URL(location).searchParams.get("code");
    expect(authCode).toBeTruthy();

    const tokRes = await http(app, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode!,
        redirect_uri: "https://client.example/callback",
        client_id: client.client_id,
        code_verifier: VERIFIER,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string };
    return {
      clientId: client.client_id,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
    };
  }

  async function mcpToolOverHttp(
    app: McpAppId,
    accessToken: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ status: number; wwwAuth: string; body: Record<string, unknown> | null }> {
    const res = await http(app, "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
        "mcp-protocol-version": MODERN,
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "erasure-test", version: "1" },
          },
        },
      }),
    });
    const text = await res.text();
    return {
      status: res.status,
      wwwAuth: res.headers.get("www-authenticate") ?? "",
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    };
  }

  beforeAll(async () => {
    dbUrl = await migratedDb("mcp_erasure_isolation");
    sql = new SQL({ url: dbUrl, max: 4 });
    people = new PgPeopleStore(sql, forgetUnboundPhoneConnectorData);
    oauth = new PgOAuthStore(sql);
    await oauth.migrate();

    let mcpHandler!: ReturnType<typeof createMcpHandler>;
    const apps = defaultApps();
    const hostMap = { ...defaultHostMap(apps), ...devHostMap() };

    const api = createPublicApi({
      store: people,
      env: { PLATFORM_ENV: "dev" },
      hashKey: HASH_KEY,
      sessionSecret: SESSION_SECRET,
      now: () => now,
      minStartMs: 0,
      minVerifyMs: 0,
      otp,
      turnstile: { verify: async () => true },
      log: () => {},
      onForget: async (ctx) => {
        if (isMcpAppId(ctx.app.id)) await mcpHandler.forgetPerson(ctx.personId, ctx.app.id);
      },
      onEraseAccount: async (personId) => {
        await mcpHandler.forgetPerson(personId);
      },
    });
    phoneHashOf = (e164) => api.accounts.phoneHash(e164);

    const issuer = (a: McpApp) => `http://${hostForApp[a.id]}`;
    mcpHandler = createMcpHandler({
      apps,
      store: oauth,
      issuer,
      hostMap,
      env: { PLATFORM_ENV: "dev" },
      now: () => now,
      minOtpStartMs: 0,
      log: () => {},
      platform: platformHooks({
        store: people,
        otp: api.otp,
        accounts: api.accounts,
        sessions: api.sessions,
        authenticatedSiteSession: (app, req, cookieName) => api.authenticatedSiteSession(app, req, cookieName),
        app: (id) => (APPS as Record<string, AppInfo | undefined>)[id],
        cookieName: (id) => `sid_${id}`,
        secureCookie: false,
      }),
    });
    api.accounts.setAgeRecordedListener((phoneHash) => mcpHandler.discardAgeRefusedSignupDrafts(phoneHash));

    server = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req, srv) => (await api.fetch(req, srv)) ?? (await mcpHandler.fetch(req, srv)) ?? new Response("not found", { status: 404 }),
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server?.stop(true);
    await oauth?.close();
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  test("POST /api/me/delete erases pre-signup unbound MCP grants, bearer tokens, signup drafts, and finish-signup links on the person's current phone", async () => {
    const phone = "+12125550191";
    const phoneKey = phoneHashOf(phone);

    // 1. Before creating any account, user connects an MCP assistant on friendship and prepares a signup draft.
    const preSignupMcp = await connectMcpOverHttp("friendship", phone);
    const prep = await mcpToolOverHttp("friendship", preSignupMcp.accessToken, "prepare_signup", {
      firstName: "Elena",
      homeCity: "nyc",
    });
    expect(prep.status).toBe(200);
    const structured = ((prep.body?.result as Record<string, unknown> | undefined)?.structuredContent ?? {}) as Record<string, unknown>;
    expect(structured.prepared).toBe(true);
    expect(typeof structured.finish_signup_url).toBe("string");

    expect(await sql`select id from oauth.grants where phone_key = ${phoneKey} and person_id is null`).toHaveLength(1);
    expect(await sql`select grant_id from oauth.signup_drafts where phone_key = ${phoneKey}`).toHaveLength(1);
    expect(
      await sql`select id from oauth.auth_requests where redirect_uri = ${FINISH_SIGNUP_REDIRECT_URI}`,
    ).toHaveLength(1);

    // 2. Same user joins love over the web API (creating a personId without attaching it to the pre-signup friendship MCP grant).
    const loveCookie = await signInAndJoinSite("love", phone, "Elena", 29);

    // 3. Same user clicks "Delete everything" over POST /api/me/delete.
    const erased = await apiJson("love", "POST", "/api/me/delete", { scope: "all" }, loveCookie);
    expect(erased.status).toBe(200);
    expect(erased.json).toEqual({ ok: true });

    // 4. All pre-signup unbound connector grants, tokens, signup drafts, and step-up auth_requests for that phone must be erased.
    expect(await sql`select id from oauth.grants where phone_key = ${phoneKey}`).toHaveLength(0);
    expect(await sql`select grant_id from oauth.signup_drafts where phone_key = ${phoneKey}`).toHaveLength(0);
    expect(
      await sql`select id from oauth.auth_requests where redirect_uri = ${FINISH_SIGNUP_REDIRECT_URI}`,
    ).toHaveLength(0);

    const postErasureCheck = await mcpToolOverHttp("friendship", preSignupMcp.accessToken, "check_status", {});
    expect(postErasureCheck.status).toBe(401);
    expect(postErasureCheck.wwwAuth).toContain('error="invalid_token"');
  });

  test("former phone owner's app leave and account erasure after a phone change do not delete the new phone owner's signup drafts or prefill", async () => {
    const oldPhone = "+12125550192";
    const movedPhone = "+12125550193";

    // 1. oldOwner joins friendship and career on oldPhone, connects an MCP assistant on friendship, then revokes that assistant.
    const friendshipCookie = await signInAndJoinSite("friendship", oldPhone, "Arthur", 31);
    const careerCookieOld = await signInAndJoinSite("career", oldPhone, "Arthur", 31);
    expect(careerCookieOld).toContain("sid_career=");

    const oldFriendshipMcp = await connectMcpOverHttp("friendship", oldPhone);
    const [oldGrantRow] = await sql<{ id: string; phone_key: string; person_id: string }[]>`
      select id, phone_key, person_id from oauth.grants where client_id = ${oldFriendshipMcp.clientId}
    `;
    expect(oldGrantRow?.person_id).toBeTruthy();
    const oldPhoneKey = oldGrantRow!.phone_key;
    expect(await oauth.revokeGrant(oldGrantRow!.id, now)).toBe(true);

    // 2. oldOwner changes their phone number to movedPhone over HTTP (/api/me/phone/start + /api/me/phone/confirm).
    // movePhone moves live non-cloud grants to movedPhone's hash, while revoked/expired/cloud grants remain on oldPhoneKey for 30 days.
    now += 61_000;
    const startMove = await apiJson("friendship", "POST", "/api/me/phone/start", { phone: movedPhone }, friendshipCookie);
    expect(startMove.status).toBe(200);
    const confirmMove = await apiJson(
      "friendship",
      "POST",
      "/api/me/phone/confirm",
      { code: otp.last(movedPhone) },
      friendshipCookie,
    );
    expect(confirmMove.status).toBe(200);

    // Advance past the 1-hour per-phone OTP rate window (simulating later carrier recycling of oldPhone),
    // then sign oldOwner in freshly on movedPhone.
    now += 3_660_000;
    const movedCareerCookie = await signInSiteOnly("career", movedPhone);
    const movedFriendshipCookie = await signInSiteOnly("friendship", movedPhone);

    // 3. A brand-new user now holds oldPhone, connects MCP assistants on career and friendship, and prepares signup drafts on both.
    const newHolderCareerMcp = await connectMcpOverHttp("career", oldPhone);
    const careerPrep = await mcpToolOverHttp("career", newHolderCareerMcp.accessToken, "prepare_signup", {
      firstName: "Maya",
      homeCity: "sf",
    });
    expect(careerPrep.status).toBe(200);

    const newHolderFriendshipMcp = await connectMcpOverHttp("friendship", oldPhone);
    const friendshipPrep = await mcpToolOverHttp("friendship", newHolderFriendshipMcp.accessToken, "prepare_signup", {
      firstName: "Maya",
      homeCity: "sf",
    });
    expect(friendshipPrep.status).toBe(200);
    const friendshipPrepContent = ((friendshipPrep.body?.result as Record<string, unknown> | undefined)?.structuredContent ??
      {}) as Record<string, unknown>;
    const finishUrl = String(friendshipPrepContent.finish_signup_url ?? "");
    expect(finishUrl).toContain("/oauth/finish-signup?t=");

    // 4. oldOwner leaves career (POST /api/me/delete { scope: "app" }) and then erases their entire account ({ scope: "all" }).
    const leaveCareer = await apiJson("career", "POST", "/api/me/delete", { scope: "app" }, movedCareerCookie);
    expect(leaveCareer.status).toBe(200);
    expect(
      await sql`select fields from oauth.signup_drafts where phone_key = ${oldPhoneKey} and app_id = 'career'`,
    ).toHaveLength(1);

    const eraseOldOwner = await apiJson("friendship", "POST", "/api/me/delete", { scope: "all" }, movedFriendshipCookie);
    expect(eraseOldOwner.status).toBe(200);
    expect(
      await sql`select fields from oauth.signup_drafts where phone_key = ${oldPhoneKey} and app_id = 'career'`,
    ).toHaveLength(1);
    expect(
      await sql`select fields from oauth.signup_drafts where phone_key = ${oldPhoneKey} and app_id = 'friendship'`,
    ).toHaveLength(1);

    // 5. newPhoneHolder opens their finish_signup_url over HTTP and still gets their prefilled firstName="Maya".
    const newHolderSiteCookie = await signInSiteOnly("friendship", oldPhone);
    const finishPath = new URL(finishUrl).pathname + new URL(finishUrl).search;
    const finishPage = await http("friendship", finishPath, { cookie: newHolderSiteCookie });
    expect(finishPage.status).toBe(200);
    const finishHtml = await finishPage.text();
    expect(finishHtml).toMatch(/name="firstName"[^>]*value="Maya"/);
  });

  test("forgetPhone removes urn:thenetwork:finish-signup step-up auth_requests and MemoryOAuthStore matches PgOAuthStore isolation", async () => {
    const phone = "+12125550194";
    const phoneKey = "phone_key_forget_phone_194";

    for (const [label, store] of [
      ["pg", oauth],
      ["memory", new MemoryOAuthStore()],
    ] as const) {
      if (label === "pg") {
        await store.putClient({
          id: `cli_fp_friendship_${label}`,
          secretHash: null,
          name: "FP Friends",
          redirectUris: ["https://client.example/callback"],
          authMethod: "none",
          app: "friendship",
          surface: "full",
          kind: "dcr",
          createdAt: now,
        });
        await store.putClient({
          id: `cli_fp_career_${label}`,
          secretHash: null,
          name: "FP Career",
          redirectUris: ["https://client.example/callback"],
          authMethod: "none",
          app: "career",
          surface: "full",
          kind: "dcr",
          createdAt: now,
        });
      }

      const gFriendship: Grant = {
        id: `grant_fp_friendship_${label}`,
        clientId: `cli_fp_friendship_${label}`,
        app: "friendship",
        phoneKey,
        personId: null,
        scopes: ["membership:read", "profile:write"],
        resource: "http://localhost:5104/mcp",
        createdAt: now,
        expiresAt: now + 3_600_000,
        revokedAt: null,
      };
      const gCareer: Grant = {
        ...gFriendship,
        id: `grant_fp_career_${label}`,
        clientId: `cli_fp_career_${label}`,
        app: "career",
        resource: "http://localhost:5103/mcp",
      };
      await store.putGrant(gFriendship);
      await store.putGrant(gCareer);

      const stepUpFriendship: AuthRequest = {
        id: `req_stepup_friendship_${label}`,
        browserHash: "",
        clientId: gFriendship.clientId,
        app: "friendship",
        redirectUri: FINISH_SIGNUP_REDIRECT_URI,
        redirectUriOmitted: false,
        state: null,
        codeChallenge: gFriendship.id,
        scopes: ["membership:read", "profile:write"],
        resource: gFriendship.resource,
        e164: null,
        personId: null,
        step: "phone",
        createdAt: now,
        expiresAt: now + 600_000,
      };
      const stepUpCareer: AuthRequest = {
        ...stepUpFriendship,
        id: `req_stepup_career_${label}`,
        clientId: gCareer.clientId,
        app: "career",
        codeChallenge: gCareer.id,
        resource: gCareer.resource,
      };
      await store.putAuthRequest(stepUpFriendship);
      await store.putAuthRequest(stepUpCareer);

      // Per-app forgetPhone removes only friendship' grant and friendship' finish-signup step-up request.
      expect(await store.forgetPhone(phoneKey, phone, "friendship")).toBe(1);
      expect(await store.getAuthRequest(stepUpFriendship.id)).toBeUndefined();
      expect(await store.getAuthRequest(stepUpCareer.id)).toBeDefined();

      // Full forgetPhone removes remaining career grant and its finish-signup step-up request.
      expect(await store.forgetPhone(phoneKey, phone)).toBe(1);
      expect(await store.getAuthRequest(stepUpCareer.id)).toBeUndefined();
    }

    // MemoryOAuthStore.forgetPerson also preserves another phone owner's signup draft on a previously used phoneKey.
    const mem = new MemoryOAuthStore();
    const sharedKey = "recycled_phone_key_mem";
    await mem.putGrant({
      id: "grant_old_owner_revoked",
      clientId: "cli_mem_1",
      app: "friendship",
      phoneKey: sharedKey,
      personId: "person_old_owner",
      scopes: ["membership:read", "profile:write"],
      resource: "https://friends.help/mcp",
      createdAt: now - 60_000,
      expiresAt: now + 3_600_000,
      revokedAt: now - 30_000,
    });
    await mem.putGrant({
      id: "grant_new_owner_live",
      clientId: "cli_mem_2",
      app: "friendship",
      phoneKey: sharedKey,
      personId: null,
      scopes: ["membership:read", "profile:write"],
      resource: "https://friends.help/mcp",
      createdAt: now,
      expiresAt: now + 3_600_000,
      revokedAt: null,
    });
    expect(
      await mem.putSignupDraft(
        {
          grantId: "grant_new_owner_live",
          app: "friendship",
          phoneKey: sharedKey,
          fields: { firstName: "Zoe", homeCity: "nyc" },
          expiresAt: now + 600_000,
        },
        now,
      ),
    ).toBe(true);

    await mem.forgetPerson("person_old_owner");
    expect(mem.signupDrafts.get("grant_new_owner_live")?.fields).toEqual({
      firstName: "Zoe",
      homeCity: "nyc",
    });
  });
});
