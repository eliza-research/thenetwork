import { afterAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("staff /vouching/seed safety & validation and /ops/unmet-asks app scoping (Postgres)", () => {
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  test("POST /vouching/seed rejects invalid allowance and blocks banned, safety-held, or underage people", async () => {
    const url = await migratedDb("vouching_staff_seed_guards");
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 5, 16, 0, 0));
    const adminTok = "seed-guard-admin-token-0123456789";
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      tokens: `admin@*:${adminTok}`,
      adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev", NETWORK_VOUCHING_MODE: "strict_vouch_only" },
      networks: [{ id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
    });
    await service.start();
    try {
      const appDef = APPS.friendship;
      const joined = await service.accounts.join(appDef, { e164: "+12125550711", personId: null }, {
        firstName: "Sam",
        age: 28,
        homeCity: "nyc",
        consent: { sms: true, wording: appDef.consent.text },
      });
      expect(joined.ok).toBe(true);
      const person = (await service.accounts.personFor("+12125550711"))!;
      const membership = (await service.people.getMembership(person.id, "friendship"))!;

      // Invalid allowance must fail closed with 400 rather than defaulting to seedVoucherAllowance
      for (const bad of [-1, 1001, 1.5, "10"]) {
        const res = await service.fetch(new Request("http://127.0.0.1/apps/friendship/vouching/seed", {
          method: "POST",
          headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
          body: JSON.stringify({ memberId: membership.memberId, allowance: bad }),
        }));
        expect(res.status, `allowance=${String(bad)}`).toBe(400);
        expect(await res.json()).toMatchObject({ ok: false, error: "invalid_allowance" });
      }

      // Underage lowest_age person cannot be granted seed voucher
      await sql`update platform.people set lowest_age = 16 where id = ${person.id}::uuid`;
      const underageRes = await service.fetch(new Request("http://127.0.0.1/apps/friendship/vouching/seed", {
        method: "POST",
        headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
        body: JSON.stringify({ memberId: membership.memberId, allowance: 5 }),
      }));
      expect(underageRes.status).toBe(409);
      expect(await underageRes.json()).toMatchObject({ ok: false, error: "under_age" });

      // Safety-quarantined adult cannot be granted seed voucher
      await sql`update platform.people set lowest_age = 28 where id = ${person.id}::uuid`;
      await service.accounts.recordSafetyQuarantine(person.id, "test_hold", "friendship", "rep-1", clock.now());
      const heldRes = await service.fetch(new Request("http://127.0.0.1/apps/friendship/vouching/seed", {
        method: "POST",
        headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
        body: JSON.stringify({ memberId: membership.memberId, allowance: 5 }),
      }));
      expect(heldRes.status).toBe(409);
      expect(await heldRes.json()).toMatchObject({ ok: false, error: "member_blocked" });
    } finally {
      await service.close();
      await sql.close();
    }
  });

  test("GET /ops/unmet-asks enforces app-scoped staff roles and handles empty days param cleanly", async () => {
    const url = await migratedDb("ops_unmet_asks_scope");
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 5, 16, 0, 0));
    const friendTok = "friend-analyst-token-0123456789";
    const adminTok = "global-admin-token-0123456789";
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      tokens: `analyst@friendship:${friendTok},admin@*:${adminTok}`,
      adapter: () => new DryRunAdapter(() => {}),
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "career:sf", matchingEnabled: true },
      ],
    });
    await service.start();
    try {
      const at = new Date(clock.now() - 3 * 86_400_000);
      await sql`insert into network.events (app_id, at, actor_type, actor_id, type, object_type, object_id, payload) values
        ('friendship', ${at}, 'agent', null, 'unmet_ask', 'member', 'm1', '{"memberId":"m1","city":"nyc","category":"activity","topic":"board games","reason":"empty"}'::jsonb),
        ('career', ${at}, 'agent', null, 'unmet_ask', 'member', 'm2', '{"memberId":"m2","city":"sf","category":"cofounder","topic":"secret career ask","reason":"empty"}'::jsonb)`;

      // App-scoped analyst@friendship calling /apps/friendship/ops/unmet-asks must NOT see career events,
      // and empty `?days=` must default to 14 days (returning the 3-day-old friendship event) rather than 1 day.
      const scopedRes = await service.fetch(new Request("http://127.0.0.1/apps/friendship/ops/unmet-asks?days=", {
        headers: { authorization: `Bearer ${friendTok}` },
      }));
      expect(scopedRes.status).toBe(200);
      const scopedBody = await scopedRes.json() as { ok: boolean; days: number; items: Array<{ app: string; topic: string }> };
      expect(scopedBody.ok).toBe(true);
      expect(scopedBody.days).toBe(14);
      expect(scopedBody.items).toHaveLength(1);
      expect(scopedBody.items[0]).toMatchObject({ app: "friendship", topic: "board games" });

      // Global admin@* calling /ops/unmet-asks?app=career sees only career
      const careerOnlyRes = await service.fetch(new Request("http://127.0.0.1/ops/unmet-asks?app=career&days=14", {
        headers: { authorization: `Bearer ${adminTok}` },
      }));
      expect(careerOnlyRes.status).toBe(200);
      const careerBody = await careerOnlyRes.json() as { items: Array<{ app: string; topic: string }> };
      expect(careerBody.items).toHaveLength(1);
      expect(careerBody.items[0]).toMatchObject({ app: "career", topic: "secret career ask" });
    } finally {
      await service.close();
      await sql.close();
    }
  });
});
