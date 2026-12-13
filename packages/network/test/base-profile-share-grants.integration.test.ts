import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { signBlooioPayload } from "@thenetwork/blooio/webhook";
import type { AppId } from "@thenetwork/platform/apps";
import type { OtpProvider } from "@thenetwork/platform/otp";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { applyBaseProfileGrants } from "../service/base-profile-share.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { START } from "./mini.ts";

const SECRET = "whsec_shared_bps";
const APP_SECRET = "whsec_app_bps";

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  async send(e164: string) {
    const code = String(100000 + this.codes.size * 7919);
    this.codes.set(e164, code);
    return { code };
  }
}

describe.skipIf(!pgAvailable)("base profile share grant hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  const clock = new SimClock(START + 3 * DAY);
  let evtSeq = 0;
  let phoneSeq = 0;

  const nextPhone = () => `+1212555${String(4100 + ++phoneSeq).padStart(4, "0")}`;

  async function sendText(from: string, body: string, app?: AppId): Promise<string> {
    const n = ++evtSeq;
    const raw = JSON.stringify({
      id: `evt_bps_${n}`,
      type: "message.received",
      api_version: "2026-10-01",
      created_at: clock.now(),
      organization_id: "org_test",
      data: { message_id: `msg_bps_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
    });
    const secret = app ? APP_SECRET : SECRET;
    const res = await service.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}${app ? `/${app}` : ""}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-blooio-signature": signBlooioPayload(secret, raw, Math.floor(clock.now() / 1000)),
      },
      body: raw,
    }));
    expect(res.status).toBe(200);
    clock.advance(MINUTE);
    const parsed = await res.json() as { result: string };
    return parsed.result;
  }

  async function enrollTwoAppsWithGrant() {
    const phone = nextPhone();
    expect(await sendText(phone, "Sam 29", "friendship")).toBe("joined");
    expect(await sendText(phone, "love")).toBe("join_asked");
    expect(await sendText(phone, "Kit 29")).toBe("joined");
    const person = (await service.accounts.personFor(phone))!;
    expect(person).toBeDefined();
    const friendsMembership = (await service.people.getMembership(person.id, "friendship"))!;
    const slopMembership = (await service.people.getMembership(person.id, "love"))!;
    expect(await service.accounts.share(service.apps.love, { e164: phone, personId: person.id }, "friendship", ["interests"])).toBe(true);
    return {
      phone,
      personId: person.id,
      friendsMemberId: friendsMembership.memberId,
      slopMemberId: slopMembership.memberId,
      friendsRuntime: service.runtimeFor("friendship")!,
      slopRuntime: service.runtimeFor("love")!,
    };
  }

  beforeAll(async () => {
    url = await migratedDb("base_profile_share_grants_hardening");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      instance: "bps-hardening",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "ntwrk:nyc" }, { id: "friendship:nyc" }, { id: "love:nyc", matchingEnabled: false }],
      tokens: "admin:adm-tok,reviewer:rev-tok",
      webhookSecret: SECRET,
      webhookSecrets: { friendship: APP_SECRET, love: APP_SECRET },
      network: { seed: 1 },
      publicApi: { otp: new FakeOtp(), minStartMs: 0, minVerifyMs: 0 },
      adapter: () => new DryRunAdapter(() => {}),
    });
    await service.start();
  }, 120_000);

  afterAll(async () => {
    if (service) await service.close().catch(() => {});
    if (sql) await sql.close();
    if (url) await dropDb(url);
  }, 60_000);

  test("refuses out-of-range or non-integer d.now before timestamptz 22009 or 22007 aborts facet copy", async () => {
    const ctx = await enrollTwoAppsWithGrant();
    await ctx.friendsRuntime.scoped(tx => tx`insert into network.facets
      (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('friendship', ${`${ctx.friendsMemberId}:clock-climbing`}, ${ctx.friendsMemberId}, 'interest', 'rock climbing', '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - DAY)})`);

    for (const invalidNow of [253_402_300_800_000, Number.NaN, -1, clock.now() + 0.5]) {
      const copied = await applyBaseProfileGrants(
        { people: service.people, banned: async () => false, runtimeFor: app => service.runtimeFor(app), now: invalidNow },
        ctx.personId,
        { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime },
      );
      expect(copied).toBe(0);
    }

    const empty = await ctx.slopRuntime.scoped(tx => tx`select value from network.facets where app_id = 'love' and member_id = ${ctx.slopMemberId} and source = 'share_grant'`);
    expect(empty).toEqual([]);

    const copiedValid = await applyBaseProfileGrants(
      { people: service.people, banned: async () => false, runtimeFor: app => service.runtimeFor(app), now: clock.now() },
      ctx.personId,
      { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime },
    );
    expect(copiedValid).toBe(1);
  });

  test("sanitizes PostgreSQL NULL and control-char facet tags and skips control-char interest values without burning copy budget", async () => {
    const ctx = await enrollTwoAppsWithGrant();
    await ctx.friendsRuntime.scoped(async tx => {
      await tx`insert into network.facets
        (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
        values ('friendship', ${`${ctx.friendsMemberId}:multiline`}, ${ctx.friendsMemberId}, 'interest', ${"hiking\ncamping"}, '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - 40 * DAY)})`;
      await tx`insert into network.facets
        (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
        values ('friendship', ${`${ctx.friendsMemberId}:trail`}, ${ctx.friendsMemberId}, 'interest', 'trail running',
          array['outdoor', null, 'pace:fast', '', ${"bad\nline"}, 'cardio']::text[], 'matchable', 'said', 'confirmed', ${new Date(clock.now() - 35 * DAY)})`;
      for (let i = 0; i < 19; i++) {
        await tx`insert into network.facets
          (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
          values ('friendship', ${`${ctx.friendsMemberId}:budget-${i}`}, ${ctx.friendsMemberId}, 'interest', ${`budget interest ${i}`}, '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - (30 - i) * DAY)})`;
      }
    });

    const copied = await applyBaseProfileGrants(
      { people: service.people, banned: async () => false, runtimeFor: app => service.runtimeFor(app), now: clock.now() },
      ctx.personId,
      { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime },
    );
    expect(copied).toBe(20);

    const rows = await ctx.slopRuntime.scoped(tx => tx<{ value: string; tags: string[] }[]>`select value, tags
      from network.facets where app_id = 'love' and member_id = ${ctx.slopMemberId} and source = 'share_grant' order by value`);
    expect(rows).toHaveLength(20);
    expect(rows.some(r => r.value.includes("\n"))).toBe(false);
    const trail = rows.find(r => r.value === "trail running");
    expect(trail?.tags).toEqual(["outdoor", "cardio"]);
  });

  test("fails closed with 0 on non-UUID or NUL-byte personId and memberId without PostgreSQL 22P02 or 22021 and normalizes uppercase UUIDs", async () => {
    const ctx = await enrollTwoAppsWithGrant();
    await ctx.friendsRuntime.scoped(tx => tx`insert into network.facets
      (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('friendship', ${`${ctx.friendsMemberId}:uuid-case`}, ${ctx.friendsMemberId}, 'interest', 'bouldering', '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - DAY)})`);
    const deps = { people: service.people, banned: async () => false, runtimeFor: (app: AppId) => service.runtimeFor(app), now: clock.now() };

    await expect(applyBaseProfileGrants(deps, "not-a-uuid", { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).resolves.toBe(0);
    await expect(applyBaseProfileGrants(deps, `${ctx.personId}\u0000`, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).resolves.toBe(0);
    await expect(applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: `${ctx.slopMemberId}\u0000`, runtime: ctx.slopRuntime })).resolves.toBe(0);

    const cachedGrants = await service.people.shareGrants(ctx.personId);
    await sql`delete from platform.share_grants where person_id = ${ctx.personId}::uuid`;
    const staleDeps = {
      ...deps,
      people: {
        getMembership: (personId: string, app: AppId) => service.people.getMembership(personId, app),
        shareGrants: async () => cachedGrants,
      },
    };
    await expect(applyBaseProfileGrants(staleDeps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).resolves.toBe(0);

    expect(await service.accounts.share(service.apps.love, { e164: ctx.phone, personId: ctx.personId }, "friendship", ["interests"])).toBe(true);
    await expect(applyBaseProfileGrants(deps, ctx.personId.toUpperCase(), { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).resolves.toBe(1);
  });

  test("blocks cross-app interest copy when source or target has staff_safety_holds, report_safety_carryovers, or person_minor_signals", async () => {
    const ctx = await enrollTwoAppsWithGrant();
    await ctx.friendsRuntime.scoped(tx => tx`insert into network.facets
      (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('friendship', ${`${ctx.friendsMemberId}:ceramics`}, ${ctx.friendsMemberId}, 'interest', 'ceramics', '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - DAY)})`);
    const deps = { people: service.people, banned: async () => false, runtimeFor: (app: AppId) => service.runtimeFor(app), now: clock.now() };

    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${ctx.personId}::uuid, 'friendship', ${randomUUID()}::uuid, ${new Date(clock.now())})`;
    expect(await applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).toBe(0);
    await sql`delete from platform.staff_safety_holds where person_id = ${ctx.personId}::uuid`;

    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('love', 'love:nyc', 'rep_bps_1', ${ctx.personId}::uuid)`;
    expect(await applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).toBe(0);
    await sql`delete from platform.report_safety_carryovers where person_id = ${ctx.personId}::uuid`;

    await sql`insert into platform.person_minor_signals (person_id, at)
      values (${ctx.personId}::uuid, ${new Date(clock.now())})`;
    expect(await applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).toBe(0);
    await sql`delete from platform.person_minor_signals where person_id = ${ctx.personId}::uuid`;

    expect(await applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).toBe(1);
  });

  test("blocks cross-app interest copy when membership carries recycled_number review or platform ban", async () => {
    const ctx = await enrollTwoAppsWithGrant();
    await ctx.friendsRuntime.scoped(tx => tx`insert into network.facets
      (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('friendship', ${`${ctx.friendsMemberId}:astronomy`}, ${ctx.friendsMemberId}, 'interest', 'astronomy', '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - DAY)})`);
    const deps = { people: service.people, banned: async () => false, runtimeFor: (app: AppId) => service.runtimeFor(app), now: clock.now() };

    await sql`update platform.memberships set review = 'recycled_number' where person_id = ${ctx.personId}::uuid and app_id = 'friendship'`;
    expect(await applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).toBe(0);
    await sql`update platform.memberships set review = null where person_id = ${ctx.personId}::uuid and app_id = 'friendship'`;

    const banId = `ban_bps_${randomUUID()}`;
    await sql`insert into platform.bans (id, scope, person_id, reason, banned_by, at)
      values (${banId}, 'person', ${ctx.personId}::uuid, 'safety hold test', 'staff@thenetwork.test', ${new Date(clock.now())})`;
    expect(await applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).toBe(0);
    await sql`delete from platform.bans where id = ${banId}`;

    expect(await applyBaseProfileGrants(deps, ctx.personId, { app: "love", memberId: ctx.slopMemberId, runtime: ctx.slopRuntime })).toBe(1);
  });
});
