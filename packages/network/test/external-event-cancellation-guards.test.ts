import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { CITY_TZ, DAY, HOUR, SimClock, fromLocal, seedVenuesForCity } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { seedCity } from "../db/city-seed.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { LUMA_WEBHOOK_PATH, NetworkService } from "../service/service.ts";

const LUMA_SECRET = "whsec_luma_cancel_guards_test_only";
const WED_14_NYC = fromLocal(2026, 11, 18, 14, CITY_TZ.nyc);

async function signLumaWebhook(secret: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  return `sha256=${[...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("")}`;
}

async function seedFriendshipMember(
  sql: SQL,
  svc: NetworkService,
  opts: { memberId: string; phone: string; name: string; age?: number; optedOut?: boolean; nowMs: number },
): Promise<{ personId: string; phoneHash: string }> {
  const personId = randomUUID();
  const phoneHash = svc.accounts.phoneHash(opts.phone);
  const now = new Date(opts.nowMs);
  const age = opts.age ?? 29;
  await sql`
    insert into platform.people (id, lowest_age, phone_hash, created_at)
    values (${personId}::uuid, ${age}, ${phoneHash}, ${now})
  `;
  await sql`
    insert into platform.phone_identities (e164, person_id, verified_at, method, last_seen_at)
    values (${opts.phone}, ${personId}::uuid, ${now}, 'otp_sms', ${now})
  `;
  await sql`
    insert into platform.memberships (app_id, person_id, member_id, state, first_name, joined_at)
    values ('friendship', ${personId}::uuid, ${opts.memberId}, 'active', ${opts.name}, ${now})
  `;
  await sql.begin(async tx => {
    await tx`select set_config('app.app_id', 'friendship', true), set_config('app.current_app', 'friendship', true)`;
    await tx`
      insert into network.members (app_id, id, person_id, name, home_city, home_area, account_status, age, opted_out, joined_at)
      values ('friendship', ${opts.memberId}, ${personId}::uuid, ${opts.name}, 'nyc', 'soho', 'active', ${age}, ${opts.optedOut === true}, ${now})
    `;
  });
  return { personId, phoneHash };
}

describe.skipIf(!pgAvailable)("external event cancellation idempotency and recipient safety guards", () => {
  let dbUrl = "";
  let sql!: SQL;
  let svc!: NetworkService;
  let clock!: SimClock;
  let venueId = "";

  beforeAll(async () => {
    dbUrl = await migratedDb("ext_cancel_guards");
    sql = new SQL({ url: dbUrl, max: 4 });
    await seedCity(sql, "nyc");
    venueId = seedVenuesForCity("nyc")[0]!.id;
    clock = new SimClock(WED_14_NYC);
    const adapter = new BlooioAdapter({
      app: "friendship",
      from: "+12125550199",
      clock,
      log: () => {},
      provider: {
        kind: "sim",
        async send(request) {
          return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
        },
      },
    });
    svc = new NetworkService({
      url: dbUrl,
      clock,
      adapter,
      instance: "ext-cancel-guards",
      networks: [{ id: "friendship:nyc" }],
      lumaWebhookSecret: LUMA_SECRET,
      env: { PLATFORM_ENV: "dev" },
      log: () => {},
    });
    await svc.start();
  }, 120_000);

  afterAll(async () => {
    await svc?.close(true);
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  }, 60_000);

  async function sendLumaCancel(eventExternalId: string) {
    const raw = JSON.stringify({
      type: "event.canceled",
      data: { api_id: eventExternalId },
    });
    const sig = await signLumaWebhook(LUMA_SECRET, raw);
    return svc.fetch(new Request(`http://localhost${LUMA_WEBHOOK_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-luma-signature": sig,
      },
      body: raw,
    }));
  }

  test("lumaWebhook cancellation does not enqueue cancel notices or release holds for already-completed events", async () => {
    const adult = await seedFriendshipMember(sql, svc, {
      memberId: "m-completed-adult", phone: "+12125550201", name: "Iris", nowMs: WED_14_NYC,
    });
    const startAt = WED_14_NYC + 10 * HOUR;
    const evId = "ev-luma-already-completed";
    await svc.meetup.upsertExternalEvent({
      id: evId, city: "nyc", appId: "friendship", source: "host_native", platform: "luma",
      externalEventId: "evt_luma_completed_1", title: "Already Completed Hang", venueId,
      startAt, endAt: startAt + 2 * HOUR, anchorMemberId: "m-completed-adult",
      confirmedNetworkAnchors: 1, confirmedNetworkTotal: 1, approvedExternalCap: 4,
      externalCrowdDisclosed: true, reviewApproved: true, status: "completed",
    });

    const res = await sendLumaCancel("evt_luma_completed_1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, kind: "cancellation", eventId: evId });
    const items = await sql<{ person_id: string }[]>`
      select person_id::text as person_id from notify.inbox_items
      where subject_id = ${`ext_quorum:${evId}`} and event_type = 'external_event_quorum_cancel'
    `;
    expect(items).toEqual([]);
    expect(adult.personId).toBeTruthy();
  });

  test("notifyExternalEventCancellation excludes opted-out, safety-held, quarantined, verify:age:fail, and recycled-number members while notifying eligible adults", async () => {
    const eligible = await seedFriendshipMember(sql, svc, {
      memberId: "m-cancel-ok", phone: "+12125550210", name: "Clara", nowMs: WED_14_NYC,
    });
    const optedOut = await seedFriendshipMember(sql, svc, {
      memberId: "m-cancel-stop", phone: "+12125550211", name: "Stopper", optedOut: true, nowMs: WED_14_NYC,
    });
    const held = await seedFriendshipMember(sql, svc, {
      memberId: "m-cancel-held", phone: "+12125550212", name: "Held", nowMs: WED_14_NYC,
    });
    await sql`
      insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${held.personId}::uuid, 'friendship', ${randomUUID()}::uuid, ${new Date(WED_14_NYC)})
    `;
    const quarantined = await seedFriendshipMember(sql, svc, {
      memberId: "m-cancel-quar", phone: "+12125550213", name: "Quar", nowMs: WED_14_NYC,
    });
    await sql`
      insert into platform.person_safety_quarantine (person_id, origin_app, reason, active, created_at)
      values (${quarantined.personId}, 'friendship', 'review', true, ${WED_14_NYC})
    `;
    const ageFail = await seedFriendshipMember(sql, svc, {
      memberId: "m-cancel-agefail", phone: "+12125550214", name: "AgeFail", nowMs: WED_14_NYC,
    });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true), set_config('app.current_app', 'friendship', true)`;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('friendship', 'm-cancel-agefail:verify:age', 'm-cancel-agefail', 'fact', 'age check failed', '{verify:age:fail}'::text[], 'agent_private', 'vouched', 'staff', 1, 'confirmed', ${new Date(WED_14_NYC)})
      `;
    });
    const recycled = await seedFriendshipMember(sql, svc, {
      memberId: "m-cancel-recycled", phone: "+12125550215", name: "Recycled", nowMs: WED_14_NYC,
    });
    await sql`
      update platform.phone_identities set hold = 'recycled_number', hold_at = ${new Date(WED_14_NYC)}
      where person_id = ${recycled.personId}::uuid
    `;

    const startAt = WED_14_NYC + 12 * HOUR;
    const evId = "ev-luma-cancel-filter";
    await svc.meetup.upsertExternalEvent({
      id: evId, city: "nyc", appId: "friendship", source: "host_native", platform: "luma",
      externalEventId: "evt_luma_cancel_filter_1", title: "Coffee Walk", venueId,
      startAt, endAt: startAt + 2 * HOUR, anchorMemberId: "m-cancel-ok",
      confirmedNetworkAnchors: 1, confirmedNetworkTotal: 6, approvedExternalCap: 4,
      externalCrowdDisclosed: true, reviewApproved: true, status: "published",
    });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true), set_config('app.current_app', 'friendship', true)`;
      for (const mId of ["m-cancel-stop", "m-cancel-held", "m-cancel-quar", "m-cancel-agefail", "m-cancel-recycled"]) {
        await tx`
          insert into network.meetup_arrivals (id, app_id, opportunity_id, member_id, state, updated_at)
          values (${`arr-${mId}`}, 'friendship', ${evId}, ${mId}, 'en_route', ${new Date(WED_14_NYC)})
        `;
      }
    });

    const res = await sendLumaCancel("evt_luma_cancel_filter_1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, kind: "cancellation", eventId: evId });
    const items = await sql<{ person_id: string }[]>`
      select person_id::text as person_id from notify.inbox_items
      where subject_id = ${`ext_quorum:${evId}`} and event_type = 'external_event_quorum_cancel'
      order by person_id
    `;
    expect(items.map(r => r.person_id)).toEqual([eligible.personId]);
    expect(optedOut.personId).not.toEqual(eligible.personId);
  });

  test("lumaWebhook cancellation does not enqueue expired cancel notices when startAt is already in the past", async () => {
    await seedFriendshipMember(sql, svc, {
      memberId: "m-past-adult", phone: "+12125550220", name: "Nadia", nowMs: WED_14_NYC,
    });
    const pastStart = WED_14_NYC - 2 * HOUR;
    const evId = "ev-luma-cancel-past";
    await svc.meetup.upsertExternalEvent({
      id: evId, city: "nyc", appId: "friendship", source: "host_native", platform: "luma",
      externalEventId: "evt_luma_cancel_past_1", title: "Past Event", venueId,
      startAt: pastStart, endAt: pastStart + DAY, anchorMemberId: "m-past-adult",
      confirmedNetworkAnchors: 1, confirmedNetworkTotal: 1, approvedExternalCap: 4,
      externalCrowdDisclosed: true, reviewApproved: true, status: "active",
    });

    const res = await sendLumaCancel("evt_luma_cancel_past_1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, kind: "cancellation", eventId: evId });
    const items = await sql<{ person_id: string }[]>`
      select person_id::text as person_id from notify.inbox_items
      where subject_id = ${`ext_quorum:${evId}`} and event_type = 'external_event_quorum_cancel'
    `;
    expect(items).toEqual([]);
  });

  test("redelivered cancellation webhook recovers from a transient notify failure and delivers exactly one notice without releasing holds twice", async () => {
    const member = await seedFriendshipMember(sql, svc, {
      memberId: "m-cancel-retry", phone: "+12125550225", name: "RetryMember", nowMs: WED_14_NYC,
    });
    const startAt = WED_14_NYC + 10 * HOUR;
    const evId = "ev-luma-cancel-retry";
    await svc.meetup.upsertExternalEvent({
      id: evId, city: "nyc", appId: "friendship", source: "host_native", platform: "luma",
      externalEventId: "evt_luma_cancel_retry_1", title: "Retry Event", venueId,
      startAt, endAt: startAt + 2 * HOUR, anchorMemberId: "m-cancel-retry",
      confirmedNetworkAnchors: 1, confirmedNetworkTotal: 1, approvedExternalCap: 4,
      externalCrowdDisclosed: true, reviewApproved: true, status: "published",
    });

    const holdKey = `ext_event:${evId}`;
    let holdReleases = 0;
    const origRelease = svc.meetup.releaseVenueConcurrentHold.bind(svc.meetup);
    svc.meetup.releaseVenueConcurrentHold = async (key: string) => {
      if (key === holdKey) holdReleases += 1;
      return origRelease(key);
    };

    const notify = (svc as unknown as { notify: { add: (...args: unknown[]) => Promise<unknown> } }).notify;
    const origAdd = notify.add.bind(notify);
    let failFirst = true;
    notify.add = async (...args: unknown[]) => {
      if (failFirst) {
        failFirst = false;
        throw new Error("transient notify outage");
      }
      return origAdd(...args);
    };

    try {
      // First webhook transitions status to 'cancelled' and releases the hold, but notify.add transiently fails
      const first = await sendLumaCancel("evt_luma_cancel_retry_1");
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ ok: true, cancelled: true });
      expect(holdReleases).toBe(1);
      const afterFirst = await sql<{ id: string }[]>`
        select id from notify.inbox_items where subject_id = ${`ext_quorum:${evId}`}
      `;
      expect(afterFirst).toEqual([]);

      // Redelivered webhook retries notice enqueueing without releasing the venue hold again
      const second = await sendLumaCancel("evt_luma_cancel_retry_1");
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ ok: true, cancelled: false });
      expect(holdReleases).toBe(1);
      const afterSecond = await sql<{ person_id: string }[]>`
        select person_id::text as person_id from notify.inbox_items where subject_id = ${`ext_quorum:${evId}`}
      `;
      expect(afterSecond.map(r => r.person_id)).toEqual([member.personId]);

      // Third delivery is strictly idempotent (still exactly 1 notice)
      const third = await sendLumaCancel("evt_luma_cancel_retry_1");
      expect(third.status).toBe(200);
      const afterThird = await sql<{ person_id: string }[]>`
        select person_id::text as person_id from notify.inbox_items where subject_id = ${`ext_quorum:${evId}`}
      `;
      expect(afterThird.map(r => r.person_id)).toEqual([member.personId]);
    } finally {
      notify.add = origAdd;
      svc.meetup.releaseVenueConcurrentHold = origRelease;
    }
  });
});
