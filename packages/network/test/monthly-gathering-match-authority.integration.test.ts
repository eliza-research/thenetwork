import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { currentGatheringRepeatSources, gatheringMatchSourceCurrent, lockGatheringMatchSource } from "../service/monthly-gathering-match-authority.ts";
import { gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";
import { NetworkService } from "../service/service.ts";
import type { GatheringRepeatSource, NetworkState } from "../src/network.ts";

describe.skipIf(!pgAvailable)("monthly gathering match authority hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  const clock = new SimClock(Date.UTC(2027, 2, 16, 17));
  const secret = "synthetic-monthly-gathering-match-authority-secret";
  const app = APPS.ntwrk;
  const gatheringId = "33acec36-2c04-4dac-9843-eaf002677a0b";
  const groupReviewId = "e37bde0f-ea1e-473f-8092-07eba58aedce";
  const startsAt = Date.UTC(2027, 2, 16, 21);
  const endsAt = startsAt + HOUR;
  let ari: { e164: string; memberId: string; personId: string };
  let bea: { e164: string; memberId: string; personId: string };
  let validEpoch: GatheringRepeatSource;
  let baselineState: NetworkState;

  const directTx = <T>(run: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
    await tx`select set_config('app.app_id', ${app.id}, true)`;
    return run(tx);
  });

  beforeAll(async () => {
    url = await migratedDb("monthly_gathering_match_authority_hardening");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      photoStorage: null,
      notify: false,
      log: () => {},
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      reviewJudge: holdEveryItem.judge,
      tokens: "admin@ntwrk:gathering-staff",
      network: { growth: false, plans: false },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }],
      adapter: (_net, rt) => new BlooioAdapter({
        app: rt.app.id,
        from: "+12125550100",
        clock,
        log: () => {},
        provider: {
          kind: "sim",
          async send(request) {
            return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent", acceptedAt: clock.now() };
          },
        },
      }),
    });
    await service.start();

    let sequence = 0;
    const turn = (from: string, text: string, receivedAt = clock.now()): TurnRequest => ({
      messageId: `gathering-authority-${++sequence}`,
      channel: "blooio",
      from,
      to: null,
      transport: "imessage",
      app: "ntwrk",
      text,
      receivedAt,
    });
    const send = async (input: TurnRequest) => {
      const body = JSON.stringify(input);
      const headers = await svcSign(secret, {
        method: "POST",
        path: TURN_PATH,
        id: input.messageId,
        body,
        nowS: Math.floor(clock.now() / 1000),
      });
      const response = await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers, body }));
      return { status: response.status, ...await response.json() } as { status: number; replies?: string[]; reason?: string };
    };

    const joined: { e164: string; memberId: string; personId: string }[] = [];
    for (const [index, name] of ["Ari", "Bea", "Cal"].entries()) {
      const e164 = `+1212555061${index}`;
      expect(await service.accounts.invite(app, e164)).toBeTruthy();
      const result = await service.accounts.join(app, { e164, personId: null }, {
        firstName: name,
        age: 32,
        homeCity: "nyc",
        consent: { sms: true, wording: app.consent.text },
      });
      if (!result.ok) throw new Error(`Join failed: ${result.error}`);
      joined.push({ e164, memberId: result.membership.memberId, personId: result.membership.personId });
      for (const text of ["I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) {
        clock.advance(MINUTE);
        expect((await send(turn(e164, text))).status).toBe(200);
      }
    }
    ari = joined[0]!;
    bea = joined[1]!;

    const createdAt = new Date(clock.now());
    await sql`insert into network.monthly_gatherings (app_id,id,city,month,venue_kind,venue_ref,venue_name,
      starts_at,ends_at,capacity,status,revision,created_by,created_at,reviewed_by,reviewed_at)
      values ('ntwrk',${gatheringId},'nyc','2027-03','curated','mccarren-park','McCarren Park',${new Date(startsAt)},${new Date(endsAt)},
        3,'approved',1,'creator',${createdAt},'reviewer',${createdAt})`;

    const eventRef = `${gatheringRsvpReference(gatheringId)} 1`;
    for (const member of joined) {
      expect((await send(turn(member.e164, `RSVP GATHERING ${eventRef} YES WITH GROUPING`))).status).toBe(200);
    }
    await sql`insert into network.monthly_gathering_grouping_reviews
      (app_id,gathering_id,revision,review_id,fingerprint,group_count,member_count,reviewed_by,reviewed_at)
      values ('ntwrk',${gatheringId},1,${groupReviewId},${"a".repeat(64)},1,3,'reviewer',${createdAt})`;
    for (const member of joined) {
      await sql`insert into network.monthly_gathering_group_members (app_id,gathering_id,revision,review_id,group_no,member_id)
        values ('ntwrk',${gatheringId},1,${groupReviewId},1,${member.memberId})`;
    }

    clock.set(startsAt);
    const codeOf = async (phone: string) => {
      const res = await send(turn(phone, `GATHERING REFERENCE ${eventRef}`));
      return res.replies?.[0]?.match(/reference is ([a-p]{32})\./)?.[1] ?? "";
    };
    const ariCode = await codeOf(ari.e164);
    const beaCode = await codeOf(bea.e164);

    clock.set(endsAt + MINUTE);
    expect((await send(turn(ari.e164, `GATHERING ATTENDED ${eventRef} YES`))).status).toBe(200);
    expect((await send(turn(bea.e164, `GATHERING ATTENDED ${eventRef} YES`))).status).toBe(200);
    clock.advance(MINUTE);
    expect((await send(turn(ari.e164, `GATHERING FOLLOW-UP ${eventRef} ${beaCode} YES`))).status).toBe(200);
    expect((await send(turn(bea.e164, `GATHERING FOLLOW-UP ${eventRef} ${ariCode} YES`))).status).toBe(200);

    const sources = await service.runtimeFor("ntwrk")!.scoped(tx =>
      currentGatheringRepeatSources(tx, service.accountsFor(tx), app, clock.now()));
    expect(sources).toHaveLength(1);
    validEpoch = sources[0]!;

    const [saved] = await sql<{ state: NetworkState }[]>`select state from network.network_state where app_id='ntwrk' and id='ntwrk:nyc'`;
    baselineState = saved!.state;
  });

  afterAll(async () => {
    await service?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("lockGatheringMatchSource and gatheringMatchSourceCurrent fail closed without aborting the PostgreSQL transaction on NUL bytes, lone surrogates, non-object sources, or string revisions", async () => {
    await directTx(async tx => {
      const accounts = service.accountsFor(tx);
      const nulMembers: GatheringRepeatSource = { ...validEpoch, members: [`${validEpoch.members[0]}\u0000bad`, `${validEpoch.members[1]}z`] };
      await expect(lockGatheringMatchSource(tx, app, nulMembers)).resolves.toBeUndefined();
      expect(await gatheringMatchSourceCurrent(tx, accounts, app, nulMembers, clock.now())).toBe(false);

      await expect(lockGatheringMatchSource(tx, app, null as unknown as GatheringRepeatSource)).resolves.toBeUndefined();
      expect(await gatheringMatchSourceCurrent(tx, accounts, app, null as unknown as GatheringRepeatSource, clock.now())).toBe(false);

      const surrogateMembers: GatheringRepeatSource = { ...validEpoch, members: [`${validEpoch.members[0]}\ud800`, `${validEpoch.members[1]}z`] };
      await expect(lockGatheringMatchSource(tx, app, surrogateMembers)).resolves.toBeUndefined();
      expect(await gatheringMatchSourceCurrent(tx, accounts, app, surrogateMembers, clock.now())).toBe(false);

      const stringRevision = { ...validEpoch, revision: "1" } as unknown as GatheringRepeatSource;
      expect(await gatheringMatchSourceCurrent(tx, accounts, app, stringRevision, clock.now())).toBe(false);

      expect(await gatheringMatchSourceCurrent(tx, accounts, app, validEpoch, clock.now(), {
        memberId: ari.memberId,
        e164: `${ari.e164}\u0000`,
      })).toBe(false);

      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });
  });

  test("currentGatheringRepeatSources and gatheringMatchSourceCurrent reject out-of-range and non-integer timestamps without PostgreSQL 22007 or RangeError crashes", async () => {
    await directTx(async tx => {
      const accounts = service.accountsFor(tx);
      for (const badNow of [253_402_300_800_000, clock.now() + 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(await currentGatheringRepeatSources(tx, accounts, app, badNow)).toEqual([]);
        expect(await gatheringMatchSourceCurrent(tx, accounts, app, validEpoch, badNow, { memberId: ari.memberId, e164: ari.e164 })).toBe(false);
      }
      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });
  });

  test("currentGatheringRepeatSources and gatheringMatchSourceCurrent bind app.age_as_of to now so signup_eligibility minor caps are evaluated at now rather than PostgreSQL wall-clock transaction_timestamp()", async () => {
    const maturedAt = Date.UTC(2027, 0, 10, 0, 0, 0);
    await sql`insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
      values (${bea.personId}, 17, ${new Date(maturedAt)})`;
    try {
      expect(await directTx(tx => currentGatheringRepeatSources(tx, service.accountsFor(tx), app, clock.now()))).toEqual([validEpoch]);
      expect(await directTx(tx => gatheringMatchSourceCurrent(
        tx,
        service.accountsFor(tx),
        app,
        validEpoch,
        clock.now(),
        { memberId: ari.memberId, e164: ari.e164 },
      ))).toBe(true);

      await sql`update platform.signup_eligibility set eligible_at = ${new Date(clock.now() + DAY)} where person_id = ${bea.personId}`;
      expect(await directTx(async tx => {
        await tx`select set_config('app.age_as_of', '2028-01-01T00:00:00.000Z', true)`;
        const baseAccounts = service.accountsFor(tx);
        const accounts = { activeMembership: baseAccounts.activeMembership.bind(baseAccounts), lowestAge: async () => 32 };
        return currentGatheringRepeatSources(tx, accounts, app, clock.now());
      })).toEqual([]);
      expect(await directTx(async tx => {
        await tx`select set_config('app.age_as_of', '2028-01-01T00:00:00.000Z', true)`;
        const baseAccounts = service.accountsFor(tx);
        const accounts = { activeMembership: baseAccounts.activeMembership.bind(baseAccounts), lowestAge: async () => 32 };
        return gatheringMatchSourceCurrent(
          tx,
          accounts,
          app,
          validEpoch,
          clock.now(),
          { memberId: ari.memberId, e164: ari.e164 },
        );
      })).toBe(false);
    } finally {
      await sql`delete from platform.signup_eligibility where person_id = ${bea.personId}`;
    }
  });

  test("currentGatheringRepeatSources and gatheringMatchSourceCurrent enforce live platform.matching_ages staff_held and report_held restrictions before network_state is resaved", async () => {
    const rt = service.runtimeFor("ntwrk")!;
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${bea.personId}, null, ${randomUUID()}, ${new Date(clock.now())})`;
    try {
      expect(await rt.scoped(tx => currentGatheringRepeatSources(tx, service.accountsFor(tx), app, clock.now(), baselineState))).toEqual([]);
      expect(await rt.scoped(tx => gatheringMatchSourceCurrent(
        tx,
        service.accountsFor(tx),
        app,
        validEpoch,
        clock.now(),
        { memberId: ari.memberId, e164: ari.e164 },
        baselineState,
      ))).toBe(false);

      await sql`update platform.staff_safety_holds set released_apps = array['ntwrk'] where person_id = ${bea.personId} and app_id is null`;
      expect(await rt.scoped(tx => currentGatheringRepeatSources(tx, service.accountsFor(tx), app, clock.now(), baselineState))).toEqual([validEpoch]);
      expect(await rt.scoped(tx => gatheringMatchSourceCurrent(
        tx,
        service.accountsFor(tx),
        app,
        validEpoch,
        clock.now(),
        { memberId: ari.memberId, e164: ari.e164 },
        baselineState,
      ))).toBe(true);
    } finally {
      await sql`delete from platform.staff_safety_holds where person_id = ${bea.personId}`;
    }

    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('ntwrk', 'ntwrk:nyc', 'rep_carry_1', ${bea.personId})`;
    try {
      expect(await rt.scoped(tx => currentGatheringRepeatSources(tx, service.accountsFor(tx), app, clock.now(), baselineState))).toEqual([]);
      expect(await rt.scoped(tx => gatheringMatchSourceCurrent(
        tx,
        service.accountsFor(tx),
        app,
        validEpoch,
        clock.now(),
        { memberId: ari.memberId, e164: ari.e164 },
        baselineState,
      ))).toBe(false);
    } finally {
      await sql`delete from platform.report_safety_carryovers where person_id = ${bea.personId}`;
    }
  });

  test("gatheringMatchSourceCurrent and currentGatheringRepeatSources enforce 60-day declined pair cooldowns, paused stored members, and malformed JSONB state guards", async () => {
    const rt = service.runtimeFor("ntwrk")!;
    const pairKey = `${validEpoch.members[0]}|${validEpoch.members[1]}`;

    const recentlyDeclinedState: NetworkState = {
      ...baselineState,
      declined: [[pairKey, clock.now() - 10 * DAY]],
    };
    expect(await rt.scoped(tx => gatheringMatchSourceCurrent(
      tx,
      service.accountsFor(tx),
      app,
      validEpoch,
      clock.now(),
      { memberId: ari.memberId, e164: ari.e164 },
      recentlyDeclinedState,
    ))).toBe(false);

    const expiredDeclineState: NetworkState = {
      ...baselineState,
      declined: [[pairKey, clock.now() - 61 * DAY]],
    };
    expect(await rt.scoped(tx => gatheringMatchSourceCurrent(
      tx,
      service.accountsFor(tx),
      app,
      validEpoch,
      clock.now(),
      { memberId: ari.memberId, e164: ari.e164 },
      expiredDeclineState,
    ))).toBe(true);

    const pausedStoredState: NetworkState = {
      ...baselineState,
      members: baselineState.members.map(member => member.id === bea.memberId ? { ...member, state: "paused" } : member),
    };
    expect(await rt.scoped(tx => gatheringMatchSourceCurrent(
      tx,
      service.accountsFor(tx),
      app,
      validEpoch,
      clock.now(),
      { memberId: ari.memberId, e164: ari.e164 },
      pausedStoredState,
    ))).toBe(false);

    await sql`insert into network.network_state (id, version, state)
      values ('ntwrk:sf', 1, '{"members": null}'::jsonb)
      on conflict (id) do update set state = excluded.state`;
    try {
      await directTx(async tx => {
        const accounts = service.accountsFor(tx);
        expect(await currentGatheringRepeatSources(tx, accounts, app, clock.now())).toEqual([validEpoch]);
        expect(await currentGatheringRepeatSources(tx, accounts, app, clock.now(), baselineState)).toEqual([validEpoch]);
        expect(await gatheringMatchSourceCurrent(tx, accounts, app, validEpoch, clock.now(), {
          memberId: ari.memberId,
          e164: ari.e164,
        })).toBe(true);
        expect(await gatheringMatchSourceCurrent(tx, accounts, app, validEpoch, clock.now(), {
          memberId: ari.memberId,
          e164: ari.e164,
        }, baselineState)).toBe(true);
      });
    } finally {
      await sql`delete from network.network_state where id = 'ntwrk:sf'`;
    }

    await sql`update network.network_state set state = '{"members": null}'::jsonb where app_id = 'ntwrk' and id = 'ntwrk:nyc'`;
    try {
      await directTx(async tx => {
        const accounts = service.accountsFor(tx);
        expect(await currentGatheringRepeatSources(tx, accounts, app, clock.now())).toEqual([]);
        expect(await gatheringMatchSourceCurrent(tx, accounts, app, validEpoch, clock.now(), {
          memberId: ari.memberId,
          e164: ari.e164,
        })).toBe(false);
        expect(await gatheringMatchSourceCurrent(tx, accounts, app, validEpoch, clock.now(), {
          memberId: ari.memberId,
          e164: ari.e164,
        }, baselineState)).toBe(false);
        const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
        expect(alive?.ok).toBe(1);
      });
    } finally {
      await sql`update network.network_state set state = ${baselineState}::jsonb where app_id = 'ntwrk' and id = 'ntwrk:nyc'`;
    }
  });
});
