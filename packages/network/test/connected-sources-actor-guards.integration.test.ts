import { afterEach, describe, expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { NetworkService } from "../service/service.ts";
import { ConnectedSourcesService } from "../service/connected-sources.ts";

describe.skipIf(!pgAvailable)("connected-sources actor, age-blocker, returnPath, and staging guards", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  async function boot() {
    const url = await migratedDb("connected_sources_actor_guards");
    const sql = new SQL({ url, max: 6 });
    const clock = new SimClock(Date.UTC(2026, 9, 20, 18, 0));
    const initiatePayloads: Array<Record<string, unknown>> = [];

    const service = new NetworkService({
      url,
      clock,
      photoStorage: null,
      log: () => {},
      env: {
        PLATFORM_ENV: "dev",
        CLEF_RATINGS: "off",
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test",
      },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }],
      connectedSourcesFetch: async (_input, init) => {
        if (typeof init?.body === "string") {
          initiatePayloads.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return Response.json({
          url: "https://accounts.google.com/o/oauth2/v2/auth?state=ok",
          connectionId: "00000000-0000-4000-8000-000000000999",
        });
      },
    });

    cleanups.push(async () => {
      await service.close();
      await sql.close();
      await dropDb(url);
    });

    await service.start();
    const api = service.publicApi;

    async function joinAdult(phone: string, firstName: string) {
      const invite = await service.accounts.invite(APPS.ntwrk, phone);
      if (!invite) throw new Error("missing invite");
      const joined = await service.accounts.join(APPS.ntwrk, { e164: phone, personId: invite.personId }, {
        firstName,
        age: 30,
        homeCity: "nyc",
        consent: { sms: true, wording: APPS.ntwrk.consent.text },
      });
      if (!joined.ok) throw new Error(`join failed: ${joined.error}`);
      const { token } = await api.sessions.create("ntwrk", phone, joined.membership.personId);
      const cookie = `sid_ntwrk=${token}`;
      return { phone, cookie, ...joined.membership };
    }

    async function callApi(method: "GET" | "POST", path: string, cookie: string, body?: object) {
      const res = await api.fetch(new Request(`http://127.0.0.1:5101${path}`, {
        method,
        headers: {
          host: "127.0.0.1:5101",
          origin: "http://127.0.0.1:5101",
          cookie,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }));
      return { status: res!.status, body: await res!.json() as Record<string, unknown> };
    }

    return { url, sql, clock, service, initiatePayloads, joinAdult, callApi };
  }

  test("blocks recycled_number review, restricted membership, age_check_carryovers, verify:age:fail, signup_eligibility, and protocol-relative returnPath", async () => {
    const { sql, clock, initiatePayloads, joinAdult, callApi } = await boot();

    // 1. Clean adult passes GET /api/sources and POST /api/sources/google/start,
    //    and protocol-relative returnPath ("//evil.com") falls back to "/connect".
    const clean = await joinAdult("+12125550901", "Clean");
    const cleanGet = await callApi("GET", "/api/sources", clean.cookie);
    expect(cleanGet.status).toBe(200);
    expect(cleanGet.body).toMatchObject({ ok: true, hasAccount: true, held: false, adultsOnly: false });

    const cleanStart = await callApi("POST", "/api/sources/google/start", clean.cookie, { returnPath: "//evil-host/phish" });
    expect(cleanStart.status).toBe(200);
    expect(initiatePayloads.at(-1)?.redirectUrl).toBe("http://127.0.0.1:5101/connect?connected=google");

    // 2. Membership under review ('recycled_number') -> held on GET, 403 review on POST.
    const reviewed = await joinAdult("+12125550902", "Reviewed");
    await sql`update platform.memberships set review='recycled_number' where person_id=${reviewed.personId}::uuid and app_id='ntwrk'`;
    const revGet = await callApi("GET", "/api/sources", reviewed.cookie);
    expect(revGet.status).toBe(200);
    expect(revGet.body).toMatchObject({ ok: true, held: true });
    const revStart = await callApi("POST", "/api/sources/google/start", reviewed.cookie, {});
    expect(revStart.status).toBe(403);
    expect(revStart.body.error).toBe("review");

    // 3. Restricted membership -> held on GET, 403 review on POST.
    const restricted = await joinAdult("+12125550903", "Restricted");
    await sql`update platform.memberships set state='restricted' where person_id=${restricted.personId}::uuid and app_id='ntwrk'`;
    const resGet = await callApi("GET", "/api/sources", restricted.cookie);
    expect(resGet.status).toBe(200);
    expect(resGet.body).toMatchObject({ ok: true, held: true });
    const resStart = await callApi("POST", "/api/sources/google/start", restricted.cookie, {});
    expect(resStart.status).toBe(403);
    expect(resStart.body.error).toBe("review");

    // 4. age_check_carryovers -> adultsOnly on GET, 403 adults_only on POST.
    const carryover = await joinAdult("+12125550904", "Carryover");
    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${carryover.personId}::uuid, 'ntwrk')`;
    const carryGet = await callApi("GET", "/api/sources", carryover.cookie);
    expect(carryGet.status).toBe(200);
    expect(carryGet.body).toMatchObject({ ok: true, adultsOnly: true });
    const carryStart = await callApi("POST", "/api/sources/google/start", carryover.cookie, {});
    expect(carryStart.status).toBe(403);
    expect(carryStart.body.error).toBe("adults_only");

    // 5. Confirmed verify:age:fail facet -> adultsOnly on GET, 403 adults_only on POST.
    const ageFail = await joinAdult("+12125550905", "AgeFail");
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
        values ('ntwrk', ${`${ageFail.memberId}:verify:age:fail`}, ${ageFail.memberId}, 'fact', 'age_fail', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 'confirmed', 1, ${new Date(clock.now())}, ${new Date(clock.now())})`;
    });
    const afGet = await callApi("GET", "/api/sources", ageFail.cookie);
    expect(afGet.status).toBe(200);
    expect(afGet.body).toMatchObject({ ok: true, adultsOnly: true });
    const afStart = await callApi("POST", "/api/sources/google/start", ageFail.cookie, {});
    expect(afStart.status).toBe(403);
    expect(afStart.body.error).toBe("adults_only");

    // 6. Active signup_eligibility minor hold -> adultsOnly on GET, 403 adults_only on POST.
    const minorElig = await joinAdult("+12125550906", "MinorElig");
    await sql`insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
      values (${minorElig.personId}::uuid, 16, ${new Date(clock.now() + 30 * DAY)})`;
    const meGet = await callApi("GET", "/api/sources", minorElig.cookie);
    expect(meGet.status).toBe(200);
    expect(meGet.body).toMatchObject({ ok: true, adultsOnly: true });
    const meStart = await callApi("POST", "/api/sources/google/start", minorElig.cookie, {});
    expect(meStart.status).toBe(403);
    expect(meStart.body.error).toBe("adults_only");
  }, 60_000);

  test("resolveMemberForStaging refuses restricted account_status and left_at memberships", async () => {
    const { sql, clock, joinAdult } = await boot();
    const svc = new ConnectedSourcesService({
      sql,
      env: { PLATFORM_ENV: "dev" },
      now: () => clock.now(),
    });
    const m1 = await joinAdult("+12125550907", "StagingRestricted");
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`update network.members set account_status='restricted' where app_id='ntwrk' and id=${m1.memberId}`;
    });
    expect(await (svc as any).resolveMemberForStaging(m1.personId, "ntwrk")).toBeNull();

    const m2 = await joinAdult("+12125550908", "StagingLeft");
    await sql`update platform.memberships set left_at=${new Date(clock.now())} where person_id=${m2.personId}::uuid and app_id='ntwrk'`;
    expect(await (svc as any).resolveMemberForStaging(m2.personId, "ntwrk")).toBeNull();
  }, 60_000);

  test("hasAgeCheckBlocker sees age_check_carryovers under network_service RLS with unset app.app_id (same-app and cross-app)", async () => {
    const { url, sql, clock, service, joinAdult } = await boot();
    const sameApp = await joinAdult("+12125550909", "RlsSameApp");
    const crossApp = await joinAdult("+12125550910", "RlsCrossApp");
    const cleanAdult = await joinAdult("+12125550911", "RlsClean");

    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${sameApp.personId}::uuid, 'ntwrk')`;
    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${crossApp.personId}::uuid, 'friendship')`;

    const roleSql = new SQL({ url, max: 1 });
    cleanups.push(async () => { await roleSql.close(); });
    await roleSql`set role network_service`;
    await roleSql`select set_config('app.app_id', '', false)`;

    // Prove RLS hides the carryover rows when app.app_id is unset on network_service
    const rawVisible = await roleSql<{ person_id: string }[]>`
      select person_id::text as person_id from platform.age_check_carryovers
      where person_id in (${sameApp.personId}::uuid, ${crossApp.personId}::uuid)
    `;
    expect(rawVisible).toEqual([]);

    const roleAccounts = new Accounts(service.accounts.store, {
      hashKey: "test-rls-hash-key",
      now: () => clock.now(),
      apps: id => APPS[id],
      sql: roleSql,
    });
    expect(await roleAccounts.hasAgeCheckBlocker(sameApp.personId, sameApp.phone)).toBe(true);
    expect(await roleAccounts.hasAgeCheckBlocker(crossApp.personId, crossApp.phone)).toBe(true);
    expect(await roleAccounts.hasAgeCheckBlocker(cleanAdult.personId, cleanAdult.phone)).toBe(false);
  }, 60_000);
});
