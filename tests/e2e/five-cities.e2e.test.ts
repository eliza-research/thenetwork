import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LAUNCH_CITIES, type City } from "../../packages/core/src/index.ts";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { APP_IDS, type AppId } from "../../packages/platform/src/apps.ts";
import { pkceS256 } from "../../packages/mcp/src/util.ts";
import { ADMIN_TOKEN, Browser, newPhone, pgAvailable, rpc, startStack, toolData, VERIFIER, webJoin, type Stack } from "./harness.ts";

const T = 180_000;
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

const hidden = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];

const CITY_FIXTURES = {
  chicago: { neighborhood: "West Loop", tz: "America/Chicago", launchStatus: "waitlist" },
  la: { neighborhood: "Silver Lake", tz: "America/Los_Angeles", launchStatus: "waitlist" },
  miami: { neighborhood: "Wynwood", tz: "America/New_York", launchStatus: "waitlist" },
  nyc: { neighborhood: "East Village", tz: "America/New_York", launchStatus: "active" },
  sf: { neighborhood: "Hayes Valley", tz: "America/Los_Angeles", launchStatus: "waitlist" },
} satisfies Record<City, { neighborhood: string; tz: string; launchStatus: "active" | "waitlist" }>;

describe.skipIf(!pgAvailable)("five cities end to end (HTTP join routing and MCP prepare_signup)", () => {
  let st: Stack;
  let sql: SQL;
  let staff: HttpServer;
  const staffHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` };

  beforeAll(async () => {
    st = await startStack({ allFiveCities: true });
    sql = new SQL({ url: st.url, max: 2 });
    staff = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => st.svc.fetch(req) });
  }, T);

  afterAll(async () => {
    await staff?.stop(true);
    await sql?.close();
    await st?.close();
  }, T);

  test("all 20 <app>:<city> networks are seeded and mounted in NetworkService", async () => {
    const dbNets = (await sql`select id from platform.networks order by id`).map((r: any) => String(r.id));
    expect(dbNets).toHaveLength(APP_IDS.length * LAUNCH_CITIES.length);
    for (const app of APP_IDS) {
      for (const city of LAUNCH_CITIES) {
        const id = `${app}:${city}`;
        expect(dbNets).toContain(id);
        expect(st.svc.runtimes.has(id)).toBe(true);
      }
    }
  }, T);

  test("HTTP join routes all four apps into each of the five city runtimes with scoped database reads", async ({ annotate }) => {
    const joinedIds: string[] = [];
    for (const app of APP_IDS) {
      for (const city of LAUNCH_CITIES) {
        const phone = newPhone();
        const route = `${app}:${city}`;
        if (app === "ntwrk") {
          const invite = await fetch(new URL("/apps/ntwrk/invite", staff.url), {
            method: "POST",
            headers: { ...staffHeaders, "content-type": "application/json" },
            body: JSON.stringify({ phone }),
          });
          expect(invite.status, route).toBe(200);
        }
        const j = await webJoin(st, app, phone, {
          age: 28,
          firstName: `Ari${city}`,
          homeCity: city,
          neighborhood: CITY_FIXTURES[city].neighborhood,
        });
        expect(j.res.status, `${route} ${JSON.stringify(j.body)}`).toBe(200);
        expect(j.body.membership.state, route).toBe("active");

        const [member, ...otherMemberships] = await sql<{ id: string; app_id: AppId; home_city: City; profile: unknown }[]>`
          select m.id, m.app_id, m.home_city, ms.profile
          from network.members m
          join platform.phone_identities ph on ph.person_id = m.person_id
          join platform.memberships ms on ms.member_id = m.id and ms.app_id = m.app_id
          where ph.e164 = ${phone}
        `;
        if (!member) throw new Error(`HTTP join created no member for ${route}`);
        expect(otherMemberships, route).toEqual([]);
        expect(member, route).toMatchObject({ app_id: app, home_city: city });
        const profile: unknown = typeof member.profile === "string" ? JSON.parse(member.profile) : member.profile;
        expect(profile, route).toMatchObject({ homeCity: city });

        const rt = await st.svc.runtimeOfMember(app, member.id);
        expect(rt, route).toMatchObject({ id: route, city });
        joinedIds.push(member.id);
      }
    }
    expect(joinedIds).toHaveLength(20);
    const visibleByApp: Array<{ app: AppId; members: number }> = [];
    for (const app of APP_IDS) {
      const visible = await sql.begin(async tx => {
        await tx`set local role network_service`;
        await tx`select set_config('app.app_id', ${app}, true)`;
        return tx<{ app: AppId; city: City }[]>`
          select app_id as app, home_city as city from network.members
          where id = any(${tx.array(joinedIds, "TEXT")})
          order by home_city
        `;
      });
      expect(visible, app).toEqual([...LAUNCH_CITIES].sort().map(city => ({ app, city })));
      visibleByApp.push({ app, members: visible.length });
    }
    await annotate(JSON.stringify({ joined: joinedIds.length, visibleByApp, otpProvider: st.otp.name }), "LT-CORE-13 routing");
  }, T);

  test("staff HTTP reports launch waitlists, time zones, and all app networks for the five cities", async ({ annotate }) => {
    const res = await fetch(new URL("/ops/cities", staff.url), { headers: staffHeaders });
    expect(res.status).toBe(200);
    const cities = Object.entries(CITY_FIXTURES).map(([city, { tz, launchStatus }]) => ({
      city, tz, launchStatus, activeNetworks: [...APP_IDS].sort().map(app => `${app}:${city}`),
    }));
    const readiness: unknown = await res.json();
    expect(readiness).toMatchObject({ ok: true, cities });
    await annotate(JSON.stringify(cities), "LT-CORE-13 readiness");

    const waitlistRoutes = LAUNCH_CITIES.filter(city => city !== "nyc").flatMap(city => APP_IDS.map(app => ({ app, city })));
    const disabled = await sql<{ id: string }[]>`select id from platform.networks where city <> 'nyc' and not matching_enabled order by id`;
    expect(waitlistRoutes).toHaveLength(16);
    const waitlistIds = waitlistRoutes.map(({ app, city }) => `${app}:${city}`).sort();
    expect(disabled.map(row => row.id)).toEqual(waitlistIds);
    expect(await sql`select matching_enabled from platform.networks where id = 'friends:nyc'`).toEqual([{ matching_enabled: true }]);

    const matching = (app: AppId, city: City, on: boolean) => fetch(new URL(`/apps/${app}/matching?city=${city}`, staff.url), {
      method: "POST",
      headers: { ...staffHeaders, "content-type": "application/json" },
      body: JSON.stringify({ on }),
    });
    for (const { app, city } of waitlistRoutes) {
      const blocked = await matching(app, city, true);
      expect(blocked.status, `${app}:${city}`).toBe(409);
      expect(await blocked.json(), `${app}:${city}`).toMatchObject({ ok: false, reason: "matching_not_allowed" });
    }
    const refused = await sql<{ target_id: string }[]>`
      select target_id from network.staff_audit
      where action = 'config' and detail->>'phase' = 'refused' and detail->>'reason' = 'matching_not_allowed'
      order by target_id
    `;
    expect(refused.map(row => row.target_id)).toEqual(waitlistIds.map(id => `matching_${id}`));

    const friendsHealth = async () => {
      const response = await fetch(new URL("/apps/friends/health?city=nyc", staff.url), { headers: staffHeaders });
      expect(response.status).toBe(200);
      const health: unknown = await response.json();
      return health;
    };
    expect(await friendsHealth()).toMatchObject({ network: "friends:nyc", matchingAllowed: true, matchingEnabled: false });
    try {
      const started = await matching("friends", "nyc", true);
      expect(started.status).toBe(200);
      expect(await started.json()).toMatchObject({ ok: true });
      expect(await friendsHealth()).toMatchObject({ network: "friends:nyc", matchingEnabled: true });
    } finally {
      const stopped = await matching("friends", "nyc", false);
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toMatchObject({ ok: true });
    }
    expect(await friendsHealth()).toMatchObject({ network: "friends:nyc", matchingAllowed: true, matchingEnabled: false });
    const enabledWaitlist = await sql`
      select n.id from platform.networks n
      left join network.network_state s on s.id = n.id
      where n.city <> 'nyc' and (n.matching_enabled or s.state->>'matchingEnabled' = 'true')
    `;
    expect(enabledWaitlist).toEqual([]);
    await annotate(JSON.stringify({ refused: refused.length, enabled: "friends:nyc", restoredOff: true, waitlistsStillOff: true }), "LT-CORE-13 matching");
  }, T);

  async function authorizeAndConfirm(app: AppId, phone: string, b: Browser) {
    const reg = await st.site(app, "/oauth/register", {
      json: { client_name: "Five-City Assistant", redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" },
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json()) as { client_id: string };
    const resource = `${st.sites[app].origin}/mcp`;
    const q = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CLAUDE,
      code_challenge: pkceS256(VERIFIER),
      code_challenge_method: "S256",
      state: "e2e-5c",
      resource,
    });
    const page = await st.site(app, `/oauth/authorize?${q}`, { browser: b });
    const rid = hidden(await page.text(), "rid")!;
    expect(rid).toBeTruthy();
    st.clock.advance(31_000);
    expect((await st.site(app, "/oauth/authorize/phone", { browser: b, form: { rid, phone } })).status).toBe(200);
    const verified = await st.site(app, "/oauth/authorize/code", { browser: b, form: { rid, code: st.otp.last(phone) ?? "000000" } });
    expect(verified.status).toBe(200);
    return { client: client.client_id, resource, rid, html: await verified.text() };
  }

  for (const city of ["chicago", "miami"] as const) {
    test(`MCP prepare_signup accepts ${city} and prefills the browser signup form`, async () => {
      const phone = newPhone();
      const b = new Browser();
      const c1 = await authorizeAndConfirm("friends", phone, b);
      const done = await st.site("friends", "/oauth/authorize/consent", { browser: b, form: { rid: c1.rid, decision: "approve" } });
      expect(done.status).toBe(303);
      const code = new URL(done.headers.get("location")!).searchParams.get("code")!;
      const tok = await st.site("friends", "/oauth/token", {
        form: { grant_type: "authorization_code", code, redirect_uri: CLAUDE, client_id: c1.client, code_verifier: VERIFIER, resource: c1.resource },
      });
      expect(tok.status).toBe(200);
      const token = ((await tok.json()) as { access_token: string }).access_token;

      const prepared = toolData(await rpc(st, "friends", "/mcp", "tools/call", {
        name: "prepare_signup",
        arguments: { firstName: "Maya", homeCity: city },
      }, token));
      expect(prepared).toMatchObject({ prepared: true, app: "friends" });

      const q2 = new URLSearchParams({
        response_type: "code",
        client_id: c1.client,
        redirect_uri: CLAUDE,
        code_challenge: pkceS256(VERIFIER),
        code_challenge_method: "S256",
        state: "e2e-5c-2",
        resource: c1.resource,
      });
      const p2 = await st.site("friends", `/oauth/authorize?${q2}`, { browser: b });
      const rid2 = hidden(await p2.text(), "rid")!;
      const opened = await st.site("friends", "/oauth/authorize/signup", { browser: b, form: { rid: rid2, decision: "open" } });
      expect(opened.status).toBe(200);
      const formHtml = await opened.text();
      expect(formHtml).toContain(`value="${city}" selected`);
      expect(formHtml).toContain('<option value="chicago"');
      expect(formHtml).toContain('<option value="miami"');

      const joined = await st.site("friends", "/oauth/authorize/signup", {
        browser: b,
        form: {
          rid: rid2,
          decision: "join",
          signupView: hidden(formHtml, "signupView")!,
          consentVersion: hidden(formHtml, "consentVersion")!,
          smsConsent: "yes",
          firstName: "Maya",
          birthdate: "1996-05-12",
          homeCity: city,
        },
      });
      expect(joined.status, (await joined.clone().text()).slice(0, 300)).toBe(200);

      const [member] = await sql`
        select m.home_city from network.members m
        join platform.phone_identities ph on ph.person_id = m.person_id
        where m.app_id = 'friends' and ph.e164 = ${phone}
      `;
      expect(member?.home_city).toBe(city);
    }, T);
  }
});
