import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { MINUTE, publicAppId, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { TURN_PATH, UPDATES_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";

test.skipIf(!pgAvailable)("updatesFor and inboxUpdateOutcomes enforce safety holds, quarantine, trust hold, opt-out, minor signals, and age-check failures", async () => {
  const url = await migratedDb("network_updates_safety_guards");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 20, 17));
  const phone = "+12125550491";
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [
      { id: "love:nyc", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: false },
    ],
  });
  try {
    await service.start();
    const joinLove = await service.accounts.join(APPS.love, { e164: phone, personId: null }, {
      firstName: "Ari", age: 27, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
    });
    if (!joinLove.ok) throw new Error(`love join failed: ${joinLove.error}`);
    const { personId, memberId: loveMemberId } = joinLove.membership;

    const joinFriend = await service.accounts.join(APPS.friendship, { e164: phone, personId }, {
      firstName: "Ari", age: 27, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    if (!joinFriend.ok) throw new Error(`friendship join failed: ${joinFriend.error}`);
    const { memberId: friendMemberId } = joinFriend.membership;

    const notify = service.notify!;
    await notify.add({ personId, app: "love", eventType: "info", subjectId: "love-item-1", urgency: "normal", summary: "A new love intro is waiting." }, clock.now());
    await notify.add({ personId, app: "friendship", eventType: "info", subjectId: "friend-adult-1", urgency: "normal", summary: "Join the 21+ cocktail bar mixer tonight." }, clock.now());
    await notify.add({ personId, app: "friendship", eventType: "info", subjectId: "friend-safe-1", urgency: "normal", summary: "A park walk reminder for Saturday." }, clock.now());

    // 1) Active staff safety hold blocks updatesFor and leaves items unseen
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${personId}::uuid, null, ${randomUUID()}::uuid, ${new Date(clock.now())})`;
    expect(await service.updatesFor(personId, "love", "claude", undefined, () => true)).toEqual([]);
    expect(await service.updatesFor(personId, "friendship", "claude", undefined, () => true)).toEqual([]);
    expect((await sql`select id from notify.inbox_items where person_id=${personId} and seen_at is not null`).length).toBe(0);
    await sql`delete from platform.staff_safety_holds where person_id=${personId}::uuid`;

    // 2) Active safety quarantine blocks updatesFor and leaves items unseen
    await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${personId}, 'under_review', 'love', true, ${clock.now()})`;
    expect(await service.updatesFor(personId, "love", "claude", undefined, () => true)).toEqual([]);
    expect((await sql`select id from notify.inbox_items where person_id=${personId} and seen_at is not null`).length).toBe(0);
    await sql`delete from platform.person_safety_quarantine where person_id=${personId}`;

    // 3) Runtime trust hold blocks updatesFor and leaves items unseen
    const loveRt = service.runtimeFor("love")!;
    await loveRt.unitOfWork(n => { n.trust.add(loveMemberId as any, clock.now(), "staff_hold", 6); });
    expect(await service.updatesFor(personId, "love", "claude", undefined, () => true)).toEqual([]);
    expect((await sql`select id from notify.inbox_items where person_id=${personId} and app_id='love' and seen_at is not null`).length).toBe(0);
    await loveRt.unitOfWork(n => { n.trust.lift(loveMemberId as any, clock.now()); });

    // 4) Opted-out member in network.members gets no updates and leaves items unseen
    await sql`update network.members set opted_out = true where app_id = 'love' and id = ${loveMemberId}`;
    expect(await service.updatesFor(personId, "love", "claude", undefined, () => true)).toEqual([]);
    expect((await sql`select id from notify.inbox_items where person_id=${personId} and app_id='love' and seen_at is not null`).length).toBe(0);
    await sql`update network.members set opted_out = false where app_id = 'love' and id = ${loveMemberId}`;

    // 5) Open minor signal on stated-adult member withholds love updates and retires unbound 21+ friendship updates
    await sql`insert into platform.person_minor_signals (person_id, at) values (${personId}::uuid, ${new Date(clock.now())})`;
    expect(await service.updatesFor(personId, "love", "claude", undefined, () => true)).toEqual([]);
    expect((await sql`select id from notify.inbox_items where person_id=${personId} and app_id='love' and seen_at is not null`).length).toBe(0);
    const friendWhileMinor = await service.updatesFor(personId, "friendship", "claude", undefined, () => true);
    expect(friendWhileMinor.map(u => u.summary)).toEqual(["A park walk reminder for Saturday."]);
    await sql`delete from platform.person_minor_signals where person_id=${personId}::uuid`;

    // 6) Confirmed verify:age:fail on stated-adult member withholds love updates
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from)
      values ('friendship', ${friendMemberId + ":verify:age"}, ${friendMemberId}, 'fact', 'failed', array['verify:age:fail'], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now())})`;
    expect(await service.updatesFor(personId, "love", "claude", undefined, () => true)).toEqual([]);
    await sql`delete from network.facets where app_id = 'friendship' and member_id = ${friendMemberId} and 'verify:age:fail' = any(tags)`;

    // 7) Clean verified adult receives the withheld love update
    const cleanLove = await service.updatesFor(personId, "love", "claude", undefined, () => true);
    expect(cleanLove.map(u => u.summary)).toEqual(["A new love intro is waiting."]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("sharedAction UPDATES_PATH refuses safety-held, quarantined, and trust-held members without marking items seen", async () => {
  const url = await migratedDb("network_shared_updates_safety_guards");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
  const secret = "synthetic-updates-guard-secret-20261222";
  const phone = "+12125550492";
  const service = new NetworkService({
    url, clock, photoStorage: null, instance: "updates-guard-test",
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    log: () => {},
  });
  let server: Awaited<ReturnType<typeof serveHttp>> | undefined;
  try {
    await service.start();
    server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => service.fetch(req) });
    const post = async (path: string, body: object) => {
      const fields = body as Record<string, unknown>;
      const raw = JSON.stringify(body);
      const id = path === UPDATES_PATH ? `${fields.messageId}:updates` : String(fields.messageId);
      return fetch(new URL(path, server!.url), {
        method: "POST",
        headers: { "content-type": "application/json", ...await svcSign(secret, { method: "POST", path, id, body: raw, nowS: Math.floor(clock.now() / 1000) }) },
        body: raw,
      });
    };
    const turn = (messageId: string, text: string): TurnRequest => ({
      messageId, channel: "blooio", from: phone, to: null, text, transport: "imessage", receivedAt: clock.now(), app: publicAppId("friendship"),
    });
    for (const [index, text] of ["friends.help", "Ari, 29", "I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"].entries()) {
      clock.advance(MINUTE);
      expect((await post(TURN_PATH, turn(`setup-${index}`, text))).status).toBe(200);
    }
    const opened = await post(TURN_PATH, turn("open-guard-1", "Tell me about the weather"));
    expect(opened.status).toBe(200);
    const body = await opened.json() as { outcome: string; memberId: string };
    expect(body.outcome).toBe("open");
    const memberId = body.memberId;
    const personId = (await service.accounts.personFor(phone))!.id;

    await service.notify!.add({ personId, app: "friendship", eventType: "fixture", subjectId: "held-item", urgency: "normal", summary: "Guarded inbox update." }, clock.now());

    // Staff safety hold -> 403 membership_unavailable, item remains unseen
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${personId}::uuid, null, ${randomUUID()}::uuid, ${new Date(clock.now())})`;
    const heldRes = await post(UPDATES_PATH, { channel: "blooio", messageId: "open-guard-1", app: publicAppId("friendship"), memberId });
    expect(heldRes.status).toBe(403);
    expect((await sql`select seen_at from notify.inbox_items where person_id=${personId} and subject_id='held-item'`)[0].seen_at).toBeNull();
    await sql`delete from platform.staff_safety_holds where person_id=${personId}::uuid`;

    // Trust hold -> 403 membership_unavailable, item remains unseen
    await service.runtimeFor("friendship")!.unitOfWork(n => { n.trust.add(memberId as any, clock.now(), "staff_hold", 6); });
    const trustRes = await post(UPDATES_PATH, { channel: "blooio", messageId: "open-guard-1", app: publicAppId("friendship"), memberId });
    expect(trustRes.status).toBe(403);
    expect((await sql`select seen_at from notify.inbox_items where person_id=${personId} and subject_id='held-item'`)[0].seen_at).toBeNull();
    await service.runtimeFor("friendship")!.unitOfWork(n => { n.trust.lift(memberId as any, clock.now()); });

    // Clean member can now read the update
    const okRes = await post(UPDATES_PATH, { channel: "blooio", messageId: "open-guard-1", app: publicAppId("friendship"), memberId });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ items: [{ summary: "Guarded inbox update." }] });
  } finally {
    await server?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
