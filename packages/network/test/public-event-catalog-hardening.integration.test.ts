import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, MINUTE, SimClock, type NetworkEvent } from "@thenetwork/core";
import type { QueueRow } from "../../blooio/src/outbound-queue.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { importPublicEvents } from "../service/import-public-events.ts";
import { lockPublicEventContact, publicEventContactAdmission } from "../service/public-event-admission.ts";
import { readPublicEvents } from "../service/public-events.ts";
import type { NetworkState } from "../src/network.ts";
import { publicEventRevision } from "../src/public-event-revision.ts";
import { START } from "./mini.ts";

describe.skipIf(!pgAvailable)("public event catalog ingest and outbound contact admission hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  const app = "ntwrk";
  const runtimeId = "ntwrk:nyc";
  const prefs = {
    categoriesOptIn: ["hobby", "events", "social"],
    formats: ["one_to_one", "small_group", "event"],
    quietHours: [22, 8],
    maxTravelMinutes: 45,
    onlyWhenAsked: false,
  };

  const scoped = <T>(run: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
    await tx.unsafe("set local role network_service");
    await tx`select set_config('app.app_id', ${app}, true)`;
    return run(tx);
  });

  const makeQueueRow = (overrides: Partial<QueueRow> = {}): QueueRow => ({
    id: "msg-event-probe-a",
    app,
    memberId: "member-a",
    line: "+12125550199",
    to: "+12125550101",
    kind: "proactive",
    text: "Rooftop Jazz at McCarren Park?",
    mediaUrls: [],
    oppId: "opp-public-event-1",
    timeZone: "America/New_York",
    status: "sending",
    attempts: 0,
    createdAt: START,
    inDoubt: false,
    personCap: true,
    newConversation: false,
    reengagement: false,
    quietHeld: false,
    ...overrides,
  });

  beforeAll(async () => {
    url = await migratedDb("public_event_catalog_hardening");
    sql = new SQL(url);
  });

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("importPublicEvents skips feed rows with NUL bytes, C0/DEL controls, or lone UTF-16 surrogates instead of crashing PostgreSQL jsonb with 22P05", async () => {
    const clock = new SimClock(START + MINUTE);
    const validRow = {
      guid: "1001",
      title: "Evening Jazz in the Park",
      categories: "Music | Arts",
      location: "McCarren Park",
      starttime: "2026-10-08T18:00:00.000",
      endtime: "2026-10-08T19:30:00.000",
      coordinates: "40.7206,-73.9518",
      link: { url: "https://www.nycgovparks.org/events/2026/10/08/evening-jazz" },
    };
    const wireJson = "[" + [
      JSON.stringify(validRow),
      `{"guid":"1002","title":"Nul\\u0000Title","categories":"Music","location":"McCarren Park","starttime":"2026-10-08T18:00:00.000","endtime":"2026-10-08T19:30:00.000","coordinates":"40.7206,-73.9518","link":{"url":"https://www.nycgovparks.org/events/2026/10/08/nul-title"}}`,
      `{"guid":"1003","title":"Surrogate Venue","categories":"Music","location":"Pier \\ud800 North","starttime":"2026-10-08T18:00:00.000","endtime":"2026-10-08T19:30:00.000","coordinates":"40.7206,-73.9518","link":{"url":"https://www.nycgovparks.org/events/2026/10/08/surrogate-venue"}}`,
      `{"guid":"1004","title":"Escape \\u001b[31mTitle","categories":"Music","location":"McCarren Park","starttime":"2026-10-08T18:00:00.000","endtime":"2026-10-08T19:30:00.000","coordinates":"40.7206,-73.9518","link":{"url":"https://www.nycgovparks.org/events/2026/10/08/escape-title"}}`,
    ].join(",") + "]";

    const result = await importPublicEvents(sql, clock, async () => new Response(wireJson, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    }));
    expect(result).toEqual({ published: true, events: 1 });

    const published = await scoped(tx => readPublicEvents(tx, clock.now(), "nyc"));
    expect(published.map(event => event.id)).toEqual(["nyc-parks:1001"]);
  });

  test("importPublicEvents recognizes Socrata rows whose non-null listing fields omit starttime, endtime, and title while rejecting bare guid objects", async () => {
    const clock = new SimClock(START + 2 * MINUTE);
    const validRow = {
      guid: "2001",
      title: "Morning Birdwalk",
      categories: "Nature",
      parknames: "Prospect Park",
      starttime: "2026-10-09T09:00:00",
      endtime: "2026-10-09T10:30:00",
      coordinates: "40.6602,-73.9690",
      link: { url: "https://www.nycgovparks.org/events/2026/10/09/morning-birdwalk" },
    };
    const socrataNullOmittedRow = {
      guid: "2002",
      parknames: "Central Park",
      link: { url: "https://www.nycgovparks.org/events/2026/10/09/tbd-listing" },
    };

    expect(await importPublicEvents(sql, clock, async () => Response.json([validRow, socrataNullOmittedRow]))).toEqual({
      published: true,
      events: 1,
    });

    clock.advance(MINUTE);
    await expect(importPublicEvents(sql, clock, async () => Response.json([validRow, { guid: "2003" }]))).rejects.toThrow(
      "complete event listing",
    );
    const published = await scoped(tx => readPublicEvents(tx, clock.now(), "nyc"));
    expect(published.map(event => event.id)).toEqual(["nyc-parks:2001"]);
  });

  test("importPublicEvents rejects out-of-range clock readings before HTTP or SQL and skips post-9999 UTC localTime rows before PostgreSQL 22007 crashes", async () => {
    let networkCalls = 0;
    const countingFetch: typeof fetch = async () => {
      networkCalls += 1;
      return Response.json([]);
    };

    await expect(importPublicEvents(sql, { now: () => START + 0.25 }, countingFetch)).rejects.toThrow("timestamp");
    await expect(importPublicEvents(sql, { now: () => 253_402_300_800_000 }, countingFetch)).rejects.toThrow("timestamp");
    expect(networkCalls).toBe(0);

    const late9999Clock = new SimClock(Date.UTC(9999, 11, 25, 0, 0, 0));
    const in9999Row = {
      guid: "3001",
      title: "Solstice Walk",
      categories: "Nature",
      location: "McCarren Park",
      starttime: "9999-12-26T14:00:00",
      endtime: "9999-12-26T15:00:00",
      coordinates: "40.7206,-73.9518",
      link: { url: "https://www.nycgovparks.org/events/9999/12/26/solstice-walk" },
    };
    const crossesInto10000UtcRow = {
      guid: "3002",
      title: "New Year Eve Late Skate",
      categories: "Sports",
      location: "McCarren Park",
      starttime: "9999-12-31T20:00:00",
      endtime: "9999-12-31T21:00:00",
      coordinates: "40.7206,-73.9518",
      link: { url: "https://www.nycgovparks.org/events/9999/12/31/late-skate" },
    };

    expect(await importPublicEvents(sql, late9999Clock, async () => Response.json([in9999Row, crossesInto10000UtcRow]))).toEqual({
      published: true,
      events: 1,
    });
    await sql`delete from network.public_events where source = 'nyc-parks'`;
    await sql`delete from network.public_event_imports where source = 'nyc-parks'`;
  });

  test("publicEventContactAdmission binds app.age_as_of to now and enforces minor signals, birth conflicts, and safety holds across participants", async () => {
    const clock = new SimClock(START + 10 * MINUTE);
    const adultEventRow = {
      guid: "4001",
      title: "Rooftop Jazz (21 & over)",
      categories: "Music",
      location: "McCarren Park",
      starttime: "2026-10-08T19:00:00",
      endtime: "2026-10-08T21:00:00",
      coordinates: "40.7206,-73.9518",
      link: { url: "https://www.nycgovparks.org/events/2026/10/08/rooftop-jazz" },
    };
    const generalEventRow = {
      guid: "4002",
      title: "Morning Birdwalk",
      categories: "Nature",
      parknames: "Prospect Park",
      starttime: "2026-10-09T09:00:00",
      endtime: "2026-10-09T10:30:00",
      coordinates: "40.6602,-73.9690",
      link: { url: "https://www.nycgovparks.org/events/2026/10/09/morning-birdwalk" },
    };
    expect(await importPublicEvents(sql, clock, async () => Response.json([adultEventRow, generalEventRow]))).toEqual({
      published: true,
      events: 2,
    });
    const [publishedEvent] = await scoped(tx => readPublicEvents(tx, clock.now(), "nyc", "nyc-parks:4001"));
    expect(publishedEvent).toBeDefined();

    const personA = randomUUID();
    const personB = randomUUID();
    await sql`insert into platform.people (id, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest)
      values (${personA}, 26, 20000415, 20000414, 20000415, 20000415),
             (${personB}, null, 20051101, 20051100, 20051101, 20051101)`;
    await sql`insert into network.members (app_id, id, person_id, name, age, home_city, home_area, account_status, prefs, joined_at)
      values (${app}, 'member-a', ${personA}, 'Ana', 26, 'nyc', 'Williamsburg', 'active', ${prefs}::jsonb, ${new Date(START - HOUR)}),
             (${app}, 'member-b', ${personB}, 'Ben', null, 'nyc', 'Williamsburg', 'active', ${prefs}::jsonb, ${new Date(START - HOUR)})`;

    const row = makeQueueRow();
    const state = {
      opps: [{
        id: row.oppId!,
        category: "hobby",
        stage: "probing",
        participants: ["member-a", "member-b"],
        status: [["member-a", "probing"], ["member-b", "queued"]],
        plan: { eventId: (publishedEvent as NetworkEvent).id },
        publicEventRevision: publicEventRevision(publishedEvent as NetworkEvent),
        review: { decision: "approve", approver: "staff", reviewer: "operator@example.test", decidedAt: clock.now() },
      }],
    } as unknown as NetworkState;
    await sql`insert into network.network_state (id, version, state, saved_at)
      values (${runtimeId}, 1, ${state}::jsonb, ${new Date(clock.now())})
      on conflict (id) do update set version = excluded.version, state = excluded.state, saved_at = excluded.saved_at`;
    await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, type, status, opportunity_id, proactive, system, ts)
      values (${app}, ${row.id}, 'member-a', 'outbound', 'imessage', ${row.text}, 'probe', 'queued', ${row.oppId!}, true, false, ${new Date(clock.now())})`;

    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });

    await sql`update platform.people set birth_date = 20010501, birth_lower = 20010500, birth_upper = 20010501, birth_youngest = 20010501 where id = ${personB}`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({ ok: true });

    await sql`insert into platform.person_minor_signals (person_id, at) values (${personB}, ${new Date(clock.now())})`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });
    await sql`delete from platform.person_minor_signals where person_id = ${personB}`;

    await sql`update platform.people set birth_lower = 20090101, birth_upper = 20011231, birth_youngest = 20090101 where id = ${personB}`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });
    await sql`update platform.people set birth_lower = 20010500, birth_upper = 20010501, birth_youngest = 20010501 where id = ${personB}`;

    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${personB}, ${app}, ${randomUUID()}, ${new Date(clock.now())})`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });
    await sql`delete from platform.staff_safety_holds where person_id = ${personB}`;
  });

  test("publicEventContactAdmission refuses participants with birth readings when birth_date, signup age, and member or person age evidence are incomplete", async () => {
    const clock = new SimClock(START + 11 * MINUTE);
    const [publishedEvent] = await scoped(tx => readPublicEvents(tx, clock.now(), "nyc", "nyc-parks:4001"));
    expect(publishedEvent).toBeDefined();

    const [personBRow] = await sql<{ person_id: string }[]>`select person_id::text as person_id from network.members where app_id = ${app} and id = 'member-b'`;
    const personB = personBRow!.person_id;
    const row = makeQueueRow({ id: "msg-event-probe-age-missing", oppId: "opp-public-event-age-missing" });
    const state = {
      opps: [{
        id: row.oppId!,
        category: "hobby",
        stage: "probing",
        participants: ["member-a", "member-b"],
        status: [["member-a", "probing"], ["member-b", "queued"]],
        plan: { eventId: (publishedEvent as NetworkEvent).id },
        publicEventRevision: publicEventRevision(publishedEvent as NetworkEvent),
        review: { decision: "approve", approver: "staff", reviewer: "operator@example.test", decidedAt: clock.now() },
      }],
    } as unknown as NetworkState;
    await sql`update network.network_state set state = ${state}::jsonb, saved_at = ${new Date(clock.now())} where id = ${runtimeId}`;
    await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, type, status, opportunity_id, proactive, system, ts)
      values (${app}, ${row.id}, 'member-a', 'outbound', 'imessage', ${row.text}, 'probe', 'queued', ${row.oppId!}, true, false, ${new Date(clock.now())})`;

    await sql`update platform.people set lowest_age = 25, birth_date = null, birth_lower = 20010500, birth_upper = 20010501, birth_youngest = 20010501 where id = ${personB}`;
    await sql`update network.members set age = null where app_id = ${app} and id = 'member-b'`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });

    await sql`update platform.people set lowest_age = null where id = ${personB}`;
    await sql`update network.members set age = 25 where app_id = ${app} and id = 'member-b'`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });

    await sql`update platform.people set lowest_age = 25 where id = ${personB}`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({ ok: true });

    await sql`update platform.people set lowest_age = null where id = ${personB}`;
    await sql`update network.members set age = null where app_id = ${app} and id = 'member-b'`;
    await sql`insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
      values (${personB}, 17, ${new Date(clock.now() - HOUR)})`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });

    const [generalEvent] = await scoped(tx => readPublicEvents(tx, clock.now(), "nyc", "nyc-parks:4002"));
    expect(generalEvent).toBeDefined();
    const generalState = {
      opps: [{
        ...state.opps[0]!,
        plan: { eventId: (generalEvent as NetworkEvent).id },
        publicEventRevision: publicEventRevision(generalEvent as NetworkEvent),
      }],
    } as unknown as NetworkState;
    await sql`update network.network_state set state = ${generalState}::jsonb where id = ${runtimeId}`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({ ok: true });
    await sql`delete from platform.signup_eligibility where person_id = ${personB}`;

    await sql`update platform.people set lowest_age = null, birth_date = 20010501 where id = ${personB}`;
    await sql`update network.members set age = null where app_id = ${app} and id = 'member-b'`;
  });

  test("publicEventContactAdmission refuses solo-survivor co-attendance rows and fails closed on non-array opps JSONB or invalid timestamps", async () => {
    const clock = new SimClock(START + 12 * MINUTE);
    const [publishedEvent] = await scoped(tx => readPublicEvents(tx, clock.now(), "nyc", "nyc-parks:4001"));
    expect(publishedEvent).toBeDefined();

    const row = makeQueueRow({ id: "msg-event-probe-solo-survivor", oppId: "opp-public-event-solo" });
    const soloSurvivorState = {
      opps: [{
        id: row.oppId!,
        category: "hobby",
        stage: "probing",
        participants: ["member-a", "member-b"],
        status: [["member-a", "probing"], ["member-b", "no"]],
        plan: { eventId: (publishedEvent as NetworkEvent).id },
        publicEventRevision: publicEventRevision(publishedEvent as NetworkEvent),
        review: { decision: "approve", approver: "staff", reviewer: "operator@example.test", decidedAt: clock.now() },
      }],
    } as unknown as NetworkState;
    await sql`update network.network_state set state = ${soloSurvivorState}::jsonb, saved_at = ${new Date(clock.now())} where id = ${runtimeId}`;
    await sql`insert into network.messages (app_id, id, member_id, direction, channel, body, type, status, opportunity_id, proactive, system, ts)
      values (${app}, ${row.id}, 'member-a', 'outbound', 'imessage', ${row.text}, 'probe', 'queued', ${row.oppId!}, true, false, ${new Date(clock.now())})`;

    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });

    const activeState = {
      opps: [{
        ...soloSurvivorState.opps[0]!,
        status: [["member-a", "probing"], ["member-b", "queued"]],
      }],
    } as unknown as NetworkState;
    await sql`update network.network_state set state = ${activeState}::jsonb where id = ${runtimeId}`;
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now() + 0.5))).toEqual({
      ok: false,
      reason: "public_event_changed",
    });

    await sql`update network.network_state set state = '{"opps": null}'::jsonb where id = ${runtimeId}`;
    await expect(scoped(tx => lockPublicEventContact(tx, row, runtimeId))).resolves.toBeUndefined();
    expect(await scoped(tx => publicEventContactAdmission(tx, row, runtimeId, "nyc", clock.now()))).toEqual({ ok: true });
  });
});
