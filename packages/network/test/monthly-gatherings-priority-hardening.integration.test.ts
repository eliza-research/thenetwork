import { expect, test } from "vitest";
import { HOUR, MINUTE, type Clock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { eligibleGatheringInvitees, readGatheringInvitees } from "../service/monthly-gathering-priority.ts";
import { gatheringVenueStillCurrent, type StoredGatheringVenue } from "../service/monthly-gatherings.ts";
import { NetworkService } from "../service/service.ts";
import { PLAN_VENUES } from "../src/plans.ts";
import { START } from "./mini.ts";

const GATHERINGS_PATH = "/apps/ntwrk/gatherings";
const CURATED_VENUE = PLAN_VENUES.find(v => v.hours.weekday[0] <= 18 && v.hours.weekday[1] >= 21 && v.hours.weekend[0] <= 12 && v.hours.weekend[1] >= 14)!;

async function createGatheringServiceFixture(name: string, withMembers = false) {
  const url = await migratedDb(`mg_prio_${name}`);
  const sql = new SQL(url);
  let currentNow = START;
  const clock: Clock & { set: (at: number) => void; advance: (ms: number) => void } = {
    now: () => currentNow,
    set: (at: number) => { currentNow = at; },
    advance: (ms: number) => { currentNow += ms; },
  };
  const secret = `monthly-gatherings-priority-secret-${name}`;
  const service = new NetworkService({
    url,
    clock,
    photoStorage: null,
    notify: false,
    log: () => {},
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friends:nyc", matchingEnabled: false }],
    tokens: "admin@ntwrk:ntwrk-admin,admin@friends:friends-admin,reviewer@ntwrk:ntwrk-reviewer",
    consoleToken: "ntwrk-admin",
  });

  const call = (
    route: string,
    data?: object | Uint8Array,
    token: string | null = "ntwrk-admin",
    staff = "operator@example.test",
  ) => {
    const rawBody = data instanceof Uint8Array
      ? Buffer.from(data)
      : data !== undefined
        ? JSON.stringify(data)
        : undefined;
    return service.fetch(new Request(`http://localhost${route}`, {
      method: rawBody !== undefined ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        "x-network-staff-id": staff,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(rawBody !== undefined ? { body: rawBody } : {}),
    }));
  };

  let seq = 0;
  const sendTurn = async (phone: string, text: string) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      app: "ntwrk",
      from: phone,
      messageId: `mg-prio-turn-${name}-${++seq}`,
      text,
      channel: "blooio",
      transport: "imessage",
      receivedAt: clock.now(),
      to: null,
    };
    const body = JSON.stringify(input);
    const headers = await svcSign(secret, {
      method: "POST",
      path: TURN_PATH,
      id: input.messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    return service.fetch(new Request(`http://localhost${TURN_PATH}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body,
    }));
  };

  await service.start();
  const memberIds: string[] = [];
  if (withMembers) {
    for (const [idx, firstName] of ["Ari", "Bea", "Cy"].entries()) {
      const phone = `+1212555081${idx}`;
      const invite = await service.accounts.invite(APPS.ntwrk, phone);
      if (!invite) throw new Error("Fixture invite refused");
      const joined = await service.accounts.join(
        APPS.ntwrk,
        { e164: phone, personId: invite.personId },
        { firstName, age: 30 + idx, homeCity: "nyc", consent: { sms: true, wording: APPS.ntwrk.consent.text } },
      );
      if (!joined.ok) throw new Error(`Fixture join refused: ${joined.error}`);
      memberIds.push(joined.membership.memberId);
      for (const line of ["I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) {
        expect((await sendTurn(phone, line)).status).toBe(200);
      }
    }
  }

  return {
    url,
    sql,
    clock,
    service,
    call,
    memberIds,
    rt: service.runtimes.get("ntwrk:nyc")!,
    cleanup: async () => {
      await service.close();
      await sql.close();
      await dropDb(url);
    },
  };
}

test.skipIf(!pgAvailable)("POST /apps/ntwrk/gatherings/:id/review refuses wall-clock regression before created_at with 409 gathering_not_reviewable instead of PostgreSQL 23514 503 crashes", async () => {
  const fx = await createGatheringServiceFixture("review_clock_skew");
  try {
    const createdAt = Date.UTC(2026, 9, 5, 16);
    fx.clock.set(createdAt);
    const startsAt = Date.UTC(2026, 9, 10, 16);
    const created = await fx.call(GATHERINGS_PATH, {
      month: "2026-10",
      venue: { kind: "curated", id: CURATED_VENUE.id },
      startsAt,
      endsAt: startsAt + 2 * HOUR,
      capacity: 24,
    });
    expect(created.status).toBe(201);
    const { gathering } = await created.json() as { gathering: { id: string } };
    const reviewPath = `${GATHERINGS_PATH}/${gathering.id}/review`;

    fx.clock.set(createdAt - 5_000);
    const skewedApprove = await fx.call(reviewPath, { revision: 0, decision: "approve" }, "ntwrk-admin", "reviewer@example.test");
    expect({ status: skewedApprove.status, body: await skewedApprove.json() }).toEqual({
      status: 409,
      body: { ok: false, error: "gathering_not_reviewable" },
    });

    const skewedReject = await fx.call(reviewPath, { revision: 0, decision: "reject" }, "ntwrk-admin", "reviewer@example.test");
    expect({ status: skewedReject.status, body: await skewedReject.json() }).toEqual({
      status: 409,
      body: { ok: false, error: "gathering_not_reviewable" },
    });

    expect(await fx.sql`select status, revision, reviewed_at from network.monthly_gatherings where id = ${gathering.id}`).toEqual([
      { status: "draft", revision: 0, reviewed_at: null },
    ]);
    expect(await fx.sql`select action, ok from network.staff_audit where target_id = ${gathering.id} and ok = false order by id`).toEqual([
      { action: "approve_monthly_gathering", ok: false },
      { action: "reject_monthly_gathering", ok: false },
    ]);

    fx.clock.set(createdAt);
    const validApprove = await fx.call(reviewPath, { revision: 0, decision: "approve" }, "ntwrk-admin", "reviewer@example.test");
    expect(validApprove.status).toBe(200);
    expect(await validApprove.json()).toMatchObject({
      ok: true,
      gathering: { id: gathering.id, status: "approved", revision: 1, reviewedAt: createdAt },
    });
  } finally {
    await fx.cleanup();
  }
}, 45_000);

test.skipIf(!pgAvailable)("POST /apps/ntwrk/gatherings rejects post-9999 timestamps before PostgreSQL 22007 crashes and rejects overlong, blank, or control-character venue names", async () => {
  const fx = await createGatheringServiceFixture("bounds_and_venue");
  try {
    const year10000Start = Date.UTC(10000, 0, 1, 0);
    const overflowRes = await fx.call(GATHERINGS_PATH, {
      month: "9999-12",
      venue: { kind: "curated", id: CURATED_VENUE.id },
      startsAt: year10000Start,
      endsAt: year10000Start + 2 * HOUR,
      capacity: 24,
    });
    expect({ status: overflowRes.status, body: await overflowRes.json() }).toEqual({
      status: 400,
      body: { ok: false, error: "invalid_gathering" },
    });

    const listingStart = Date.UTC(2026, 10, 7, 17);
    const listingEnd = listingStart + 2 * HOUR;
    await fx.sql`insert into platform.venues
      (id, city, neighborhood, name, address, lat, lon, is_public, category, price_tier, walk_in_group_capacity, hours, status)
      values ('overlong-db-venue', 'nyc', 'Williamsburg', ${"V".repeat(205)}, '1 Park Ave', 40.72, -73.95, true, 'park', 0, 40,
        ${JSON.stringify([{ days: [0, 1, 2, 3, 4, 5, 6], openMin: 0, closeMin: 1440 }])}::jsonb, 'active')`;
    const overlongVenueRes = await fx.call(GATHERINGS_PATH, {
      month: "2026-11",
      venue: { kind: "curated", id: "overlong-db-venue" },
      startsAt: listingStart,
      endsAt: listingEnd,
      capacity: 24,
    });
    expect({ status: overlongVenueRes.status, body: await overlongVenueRes.json() }).toEqual({
      status: 400,
      body: { ok: false, error: "invalid_gathering" },
    });

    await fx.sql`insert into network.public_event_imports (source, checked_at) values ('nyc-parks', ${new Date(fx.clock.now())})`;
    for (const [sourceId, badVenue] of [
      ["202", "   "],
      ["203", "McCarren Park\nWITHDRAW GATHERING"],
    ] as const) {
      await fx.sql`insert into network.public_events
        (source, source_id, city, source_url, title, venue, area, latitude, longitude, starts_at, ends_at, category, tags)
        values ('nyc-parks', ${sourceId}, 'nyc', ${`https://www.nycgovparks.org/events/2026/11/07/f${sourceId}`}, 'Public meetup',
          ${badVenue}, ${CURATED_VENUE.area}, 40.75, -73.95, ${new Date(listingStart)}, ${new Date(listingEnd)}, 'events', '{}')`;
      const badRes = await fx.call(GATHERINGS_PATH, {
        month: "2026-11",
        venue: { kind: "listing", id: `nyc-parks:${sourceId}` },
        startsAt: listingStart,
        endsAt: listingEnd,
        capacity: 24,
      });
      expect({ sourceId, status: badRes.status, body: await badRes.json() }).toEqual({
        sourceId,
        status: 400,
        body: { ok: false, error: "invalid_gathering" },
      });
    }

    expect(await fx.sql`select id from network.monthly_gatherings`).toEqual([]);
  } finally {
    await fx.cleanup();
  }
}, 45_000);

test.skipIf(!pgAvailable)("handleMonthlyGatherings rejects invalid UTF-8 JSON bytes with 400 invalid_request and gatheringVenueStillCurrent returns false on invalid timestamps without throwing", async () => {
  const fx = await createGatheringServiceFixture("utf8_and_venue_current");
  try {
    const startsAt = Date.UTC(2026, 9, 10, 16);
    const created = await fx.call(GATHERINGS_PATH, {
      month: "2026-10",
      venue: { kind: "curated", id: CURATED_VENUE.id },
      startsAt,
      endsAt: startsAt + 2 * HOUR,
      capacity: 24,
    });
    expect(created.status).toBe(201);
    const { gathering } = await created.json() as { gathering: { id: string } };

    const invalidUtf8Review = Uint8Array.from([
      ...Buffer.from("{\"revision\":0,\"decision\":\"approve"),
      0xff,
      ...Buffer.from("\"}"),
    ]);
    const badUtf8Res = await fx.call(`${GATHERINGS_PATH}/${gathering.id}/review`, invalidUtf8Review);
    expect({ status: badUtf8Res.status, body: await badUtf8Res.json() }).toEqual({
      status: 400,
      body: { ok: false, error: "invalid_request" },
    });

    const storedRow: StoredGatheringVenue = {
      month: "2026-10",
      venue_kind: "curated",
      venue_ref: CURATED_VENUE.id,
      venue_name: CURATED_VENUE.name,
      starts_at: new Date(startsAt),
      ends_at: new Date(startsAt + 2 * HOUR),
      capacity: 24,
    };
    expect(await gatheringVenueStillCurrent(fx.sql, storedRow, fx.clock.now())).toBe(true);
    for (const badNow of [fx.clock.now() + 0.5, Number.NaN, -1, 253_402_300_800_000]) {
      expect(await gatheringVenueStillCurrent(fx.sql, storedRow, badNow)).toBe(false);
    }
    expect(await gatheringVenueStillCurrent(
      fx.sql,
      { ...storedRow, starts_at: new Date(Number.NaN) },
      fx.clock.now(),
    )).toBe(false);
  } finally {
    await fx.cleanup();
  }
}, 45_000);

test.skipIf(!pgAvailable)("eligibleGatheringInvitees deduplicates ranked member IDs, enforces positive integer capacity, and prevents PostgreSQL transaction aborts on malformed keys or NUL-byte IDs", async () => {
  const fx = await createGatheringServiceFixture("eligible_invitees", true);
  try {
    const startsAt = Date.UTC(2026, 9, 10, 16);
    const created = await fx.call(GATHERINGS_PATH, {
      month: "2026-10",
      venue: { kind: "curated", id: CURATED_VENUE.id },
      startsAt,
      endsAt: startsAt + 2 * HOUR,
      capacity: 3,
    });
    expect(created.status).toBe(201);
    const { gathering } = await created.json() as { gathering: { id: string } };
    expect((await fx.call(`${GATHERINGS_PATH}/${gathering.id}/review`, { revision: 0, decision: "approve" })).status).toBe(200);

    const [m0, m1, m2] = fx.memberIds as [string, string, string];
    const key = { id: gathering.id, revision: 1 };
    const now = fx.clock.now();

    const deduped = await eligibleGatheringInvitees(
      fx.sql,
      fx.service.accountsFor(fx.sql),
      APPS.ntwrk,
      key,
      [m0, m0, m1, m2],
      2,
      now,
    );
    expect(deduped).toEqual([m0, m1]);

    for (const badCap of [Number.NaN, 0, -2, 1.5]) {
      expect(await eligibleGatheringInvitees(
        fx.sql,
        fx.service.accountsFor(fx.sql),
        APPS.ntwrk,
        key,
        [m0, m1],
        badCap,
        now,
      )).toEqual([]);
    }

    const legacyId = `_legacy.member.${"x".repeat(205)}`;
    const legacyPhone = "+12125550819";
    const legacyInvite = await fx.service.accounts.invite(APPS.ntwrk, legacyPhone);
    if (!legacyInvite) throw new Error("Legacy invite refused");
    const legacyJoined = await fx.service.accounts.join(
      APPS.ntwrk,
      { e164: legacyPhone, personId: legacyInvite.personId },
      { firstName: "Dot", age: 34, homeCity: "nyc", consent: { sms: true, wording: APPS.ntwrk.consent.text } },
    );
    if (!legacyJoined.ok) throw new Error(`Legacy join refused: ${legacyJoined.error}`);
    const oldMemberId = legacyJoined.membership.memberId;
    await fx.sql`delete from network.messages where app_id = 'ntwrk' and member_id = ${oldMemberId}`;
    await fx.sql`delete from network.presence where app_id = 'ntwrk' and member_id = ${oldMemberId}`;
    await fx.sql`delete from network.facets where app_id = 'ntwrk' and member_id = ${oldMemberId}`;
    await fx.sql`delete from network.intents where app_id = 'ntwrk' and member_id = ${oldMemberId}`;
    await fx.sql`delete from network.channel_identities where member_id = ${oldMemberId}`;
    await fx.sql`update platform.memberships
      set member_id = ${legacyId}
      where app_id = 'ntwrk' and person_id = ${legacyJoined.membership.personId}::uuid`;
    await fx.sql`update network.members
      set id = ${legacyId}
      where app_id = 'ntwrk' and id = ${oldMemberId}`;
    await fx.sql`update network.network_state
      set state = jsonb_set(
        state,
        '{members}',
        coalesce(state->'members', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('id', ${legacyId}::text, 'name', 'Dot', 'stage', 'active', 'state', 'normal'))
      )
      where app_id = 'ntwrk' and id = 'ntwrk:nyc'`;

    await fx.sql.begin(async tx => {
      const accounts = fx.service.accountsFor(tx);
      expect(await eligibleGatheringInvitees(tx, accounts, APPS.ntwrk, { id: "not-a-uuid", revision: 1 }, [m0], 2, now)).toEqual([]);
      expect(await eligibleGatheringInvitees(tx, accounts, APPS.ntwrk, { id: gathering.id, revision: 2_147_483_648 }, [m0], 2, now)).toEqual([]);
      expect(await eligibleGatheringInvitees(tx, accounts, APPS.ntwrk, key, [`bad\u0000id`, legacyId, m0, "   ", ` ${m1} `], 2, now)).toEqual([legacyId, m0]);
      expect(await tx<{ ok: number }[]>`select 1 as ok`).toEqual([{ ok: 1 }]);
    });
  } finally {
    await fx.cleanup();
  }
}, 60_000);

test.skipIf(!pgAvailable)("GET /apps/ntwrk/gatherings/:id/priority and readGatheringInvitees fail closed on float, out-of-range, or non-monotonic clocks instead of throwing RangeError 503", async () => {
  const fx = await createGatheringServiceFixture("priority_clock", true);
  try {
    const approvedAt = fx.clock.now();
    const startsAt = Date.UTC(2026, 9, 10, 16);
    const created = await fx.call(GATHERINGS_PATH, {
      month: "2026-10",
      venue: { kind: "curated", id: CURATED_VENUE.id },
      startsAt,
      endsAt: startsAt + 2 * HOUR,
      capacity: 3,
    });
    expect(created.status).toBe(201);
    const { gathering } = await created.json() as { gathering: { id: string } };
    expect((await fx.call(`${GATHERINGS_PATH}/${gathering.id}/review`, { revision: 0, decision: "approve" })).status).toBe(200);

    const okPriority = await fx.call(`${GATHERINGS_PATH}/${gathering.id}/priority?revision=1`);
    expect(okPriority.status).toBe(200);
    const okItems = (await okPriority.json() as { items: string[] }).items;
    expect(okItems).toHaveLength(3);

    fx.clock.set(approvedAt + 1_000.5);
    const floatClockHttpRes = await fx.call(`${GATHERINGS_PATH}/${gathering.id}/priority?revision=1`);
    expect({ status: floatClockHttpRes.status, body: await floatClockHttpRes.json() }).toEqual({
      status: 404,
      body: { ok: false, error: "not_found" },
    });
    fx.clock.set(approvedAt + 5_000);

    for (const badNow of [approvedAt + 1_000.5, Number.NaN, -1, 253_402_300_800_000]) {
      await expect(readGatheringInvitees(
        fx.rt,
        tx => fx.service.accountsFor(tx),
        { id: gathering.id, revision: 1 },
        () => badNow,
      )).resolves.toBeUndefined();
    }

    let reads = 0;
    const regressedResult = await readGatheringInvitees(
      fx.rt,
      tx => fx.service.accountsFor(tx),
      { id: gathering.id, revision: 1 },
      () => {
        reads += 1;
        return reads <= 3 ? approvedAt + 5_000 : approvedAt - 1_000;
      },
    );
    expect(regressedResult).toBeUndefined();
  } finally {
    await fx.cleanup();
  }
}, 60_000);
