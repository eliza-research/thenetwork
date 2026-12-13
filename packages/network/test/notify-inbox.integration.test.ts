import { expect, test, vi } from "vitest";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

// spec/outboundAdmission.md, "Replies, quiet hours and unanswered messages limit when a send can go out"
test.skipIf(!pgAvailable)("the notification planner follows each recipient's home zone in a shared New York runtime", async () => {
  const url = await migratedDb("network_notify_home_zone");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 19, 19));
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const app = APPS.ntwrk;
    const notify = service.notify!;
    const members = [];
    for (const [phone, firstName, homeCity, quietHours] of [
      ["+12125550171", "Ari", "nyc", [23, 7]], ["+12125550172", "Mira", "sf", [18, 10]],
    ] as const) {
      const invite = await service.accounts.invite(app, phone);
      if (!invite) throw new Error("The notification fixture invitation was missing");
      const result = await service.accounts.join(app, { e164: phone, personId: invite.personId }, {
        firstName, age: 31, homeCity, consent: { sms: true, wording: app.consent.text },
      });
      if (!result.ok) throw new Error(`The notification fixture did not join: ${result.error}`);
      const { personId, memberId } = result.membership;
      expect(await service.runtimeOfMember(app.id, memberId)).toBe(service.runtimeFor("ntwrk", "nyc"));
      await sql`update network.members set prefs=prefs || ${{ quietHours: [...quietHours] }}::jsonb where app_id=${app.id} and id=${memberId}`;
      await notify.add({
        personId, app: app.id, eventType: "information", subjectId: "home-city",
        urgency: "requested", summary: "Your requested update is ready.", expiresAt: clock.now() + 2 * DAY,
      }, clock.now());
      members.push({ personId, memberId, phone });
    }
    const [ny, sf] = members;
    const planAt = async (at: number) => {
      clock.set(at);
      const { sends, holds } = await notify.plan(at);
      return { sends: sends.map(row => [row.to, row.timeZone]), holds };
    };
    expect(await planAt(Date.UTC(2026, 9, 20, 12, 30))).toEqual({
      sends: [[ny!.phone, "America/New_York"]], holds: [{ personId: sf!.personId, reason: "quiet_hours" }],
    });
    // 10:30 in New York and 07:30 in San Francisco.
    expect(await planAt(Date.UTC(2026, 9, 20, 14, 30))).toEqual({
      sends: [[ny!.phone, "America/New_York"]], holds: [{ personId: sf!.personId, reason: "quiet_hours" }],
    });
    const midday = await planAt(Date.UTC(2026, 9, 20, 18, 0));
    expect(midday.holds).toEqual([]);
    expect(midday.sends).toHaveLength(2);
    expect(midday.sends).toEqual(expect.arrayContaining([[ny!.phone, "America/New_York"], [sf!.phone, "America/Los_Angeles"]]));
    expect(await planAt(Date.UTC(2026, 9, 21, 2, 30))).toEqual({
      sends: [[ny!.phone, "America/New_York"]], holds: [{ personId: sf!.personId, reason: "quiet_hours" }],
    });
    await sql`update network.members set prefs=prefs - 'quietHours' where app_id=${app.id} and id=${ny!.memberId}`;
    const absent = await planAt(Date.UTC(2026, 9, 21, 2, 30));
    expect(absent.sends).toEqual([]);
    expect(absent.holds.map(hold => hold.personId).sort()).toEqual([ny!.personId, sf!.personId].sort());
    expect(absent.holds.every(hold => hold.reason === "quiet_hours")).toBe(true);
    await sql`update network.members set prefs=prefs || ${{ quietHours: [21.5, 9] }}::jsonb where app_id=${app.id} and id=${sf!.memberId}`;
    const halfHour = await planAt(Date.UTC(2026, 9, 21, 4, 15));
    expect(halfHour.sends).toEqual([[sf!.phone, "America/Los_Angeles"]]);
    expect(halfHour.holds.map(hold => hold.personId)).toEqual([ny!.personId]);
    expect(halfHour.holds.every(hold => hold.reason === "quiet_hours")).toBe(true);
    const insideHalfHour = await planAt(Date.UTC(2026, 9, 21, 4, 45));
    expect(insideHalfHour.sends).toEqual([]);
    expect(insideHalfHour.holds.map(hold => hold.personId).sort()).toEqual([ny!.personId, sf!.personId].sort());
    expect(insideHalfHour.holds.every(hold => hold.reason === "quiet_hours")).toBe(true);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

// spec/notificationAcknowledgement.md, "A delivered text can appear only once and its opportunity must still be current"
test.skipIf(!pgAvailable)("the inbox repairs accepted messages once and shows only current updates in the caller's app", async () => {
  const url = await migratedDb("network_notify_inbox");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const phone = "+12125550387";
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "friends:nyc", matchingEnabled: false }, { id: "peon:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const notify = service.notify!;
    const appFriends = APPS.friends, appPeon = APPS.peon;
    const [friends, peon] = await Promise.all([appFriends, appPeon].map(app => service.accounts.join(app, { e164: phone, personId: null }, {
      firstName: "Ari", age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    })));
    if (!friends?.ok || !peon?.ok) throw new Error("The fixture person did not join both apps");
    const personId = friends.membership.personId;
    expect(peon.membership.personId).toBe(personId);
    const at = () => new Date(clock.now());
    await sql`insert into network.opportunities (id,app_id,kind,state,source,city,objective) values
      ('same-opp','friends','group','SCHEDULED','network','nyc','A walk'),
      ('peon-opp','peon','group','SCHEDULED','network','nyc','A call'),
      ('closed-friends','friends','group','SKIPPED','network','nyc','A stopped plan')`;
    const accepted = async (id: string, app: "friends" | "peon", member: string, opp: string, body: string) => {
      await sql`insert into network.messages (id,app_id,member_id,direction,channel,body,type,status,opportunity_id,proactive,ts)
        values (${id},${app},${member},'outbound','imessage',${body},'reminder','queued',${opp},true,${at()})`;
      await sql`insert into platform.outbound (id,app_id,member_id,line,to_address,kind,body,fingerprint,time_zone,status,
          next_attempt_at,created_at,updated_at,sent_at,opportunity_id)
        values (${id},${app},${member},'+12125550388',${phone},'proactive',${body},${id},'America/New_York','sent',
          ${at()},${at()},${at()},${at()},${opp})`;
    };
    const oldProjection = (id: string, subjectId: string, summary: string) => notify.recordSent(
      { personId, app: "friends", eventType: "reminder", subjectId, urgency: "normal", summary },
      { deliveryId: `net:${id}`, channel: "imessage", countsTowardCap: true, sentAt: clock.now() },
    );
    const friendsId = friends.membership.memberId;
    await accepted("old-opp-text", "friends", friendsId, "same-opp", "An earlier walk reminder.");
    await oldProjection("old-opp-text", "same-opp", "An earlier walk reminder.");
    clock.advance(MINUTE);
    await accepted("walk-one", "friends", friendsId, "same-opp", "The walk is tomorrow.");
    clock.advance(MINUTE);
    await accepted("walk-two", "friends", friendsId, "same-opp", "The walk is in two hours.");
    await accepted("closed-message-id", "friends", friendsId, "closed-friends", "A skipped old plan with a message subject.");
    await oldProjection("closed-message-id", "closed-message-id", "A skipped old plan with a message subject.");
    await oldProjection("closed-opp-message", "closed-friends", "A skipped old plan with an opportunity subject.");
    await oldProjection("erased-opp-message", "erased-friends", "A removed old plan with an opportunity subject.");
    await accepted("missing-opp-text", "friends", friendsId, "missing-opp", "A plan no longer in this app.");
    await accepted("wrong-app-text", "friends", friendsId, "peon-opp", "A call belonging to another app.");
    await accepted("other-app-text", "peon", peon.membership.memberId, "peon-opp", "A call in another app.");
    await notify.add({ personId, app: "friends", eventType: "info", subjectId: "standalone", urgency: "normal", summary: "A standalone update." }, clock.now());

    const friendsRuntime = service.runtimeFor("friends")!, peonRuntime = service.runtimeFor("peon")!;
    await friendsRuntime.projectNotifications();
    await peonRuntime.projectNotifications();
    await sql`update network.messages set notification_recorded_at=null where id in ('old-opp-text','walk-two')`;
    await friendsRuntime.projectNotifications();
    const projected = await sql`select subject_id,delivery_id from notify.inbox_items where person_id=${personId}
      and delivery_id in ('net:old-opp-text','net:walk-one','net:walk-two') order by delivery_id`;
    expect([...projected]).toEqual([
      { subject_id: "same-opp", delivery_id: "net:old-opp-text" },
      { subject_id: "same-opp#walk-one", delivery_id: "net:walk-one" },
      { subject_id: "same-opp#walk-two", delivery_id: "net:walk-two" },
    ]);
    expect(await sql`select id from notify.inbox_items where subject_id='same-opp#old-opp-text'`).toEqual([]);
    expect(await sql`select delivery_id from notify.deliveries where person_id=${personId} and counts_toward_cap
      and delivery_id in ('net:walk-one','net:walk-two')`).toHaveLength(2);

    const [discarded] = await sql`select id from notify.inbox_items where subject_id='closed-friends'`;
    const limited = "T-7F3K9Q";
    const passes = () => true;
    await notify.store.insertToken({ token: limited, personId, itemIds: [`inb_${discarded.id}`], issuedAt: clock.now(), expiresAt: clock.now() + MINUTE });
    expect(await service.updatesFor(personId, "friends", "claude", "T-ZZZZZZ", passes)).toEqual([]);
    expect(await sql`select id from notify.inbox_items where person_id=${personId} and seen_at is not null`).toEqual([]);
    expect(await service.updatesFor(personId, "friends", "claude", limited, passes)).toEqual([]);
    expect((await sql`select seen_at from notify.inbox_items where id=${discarded.id}`)[0].seen_at).toBeInstanceOf(Date);
    const visible = await service.updatesFor(personId, "friends", "claude", undefined, passes);
    expect(visible.map(item => item.summary)).toEqual([
      "An earlier walk reminder.", "The walk is tomorrow.", "A standalone update.", "The walk is in two hours.",
    ]);
    expect(await service.updatesFor(personId, "friends", "web", undefined, passes)).toEqual([]);
    expect((await sql`select seen_at from notify.inbox_items where subject_id='peon-opp#other-app-text'`)[0].seen_at).toBeNull();
    expect((await service.updatesFor(personId, "peon", "claude", undefined, passes)).map(item => item.summary)).toEqual(["A call in another app."]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

// spec/notificationAcknowledgement.md: a minor reads no slop update; the age advances on the verified birthday.
test.skipIf(!pgAvailable)("a 17-year-old reads no slop update, and the same member reads it after the birthday that makes them 18", async () => {
  const url = await migratedDb("network_notify_birthday");
  const clock = new SimClock(Date.UTC(2026, 10, 20, 17));
  const phone = "+12125550391";
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "slop:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const app = APPS.slop;
    const joined = await service.accounts.join(app, { e164: phone, personId: null }, {
      firstName: "Ari", birthDate: 20081123, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    if (!joined.ok) throw new Error(`The fixture person did not join: ${joined.error}`);
    const { personId } = joined.membership;
    await service.notify!.add({ personId, app: "slop", eventType: "info", subjectId: "standalone", urgency: "normal", summary: "A standalone update." }, clock.now());
    expect(await service.updatesFor(personId, "slop", "claude", undefined, () => true)).toEqual([]);
    clock.set(Date.UTC(2026, 10, 24, 17));
    expect((await service.updatesFor(personId, "slop", "claude", undefined, () => true)).map(u => u.summary)).toEqual(["A standalone update."]);
  } finally {
    await service.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("a shared digest respects each source app at planning and provider claim and releases an unsent slot", async () => {
  const url = await migratedDb("network_notify_origin");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const phone = "+12125550391";
  const texts: string[] = [];
  const carrier = new BlooioAdapter({
    app: "ntwrk", from: "+12125550392", clock, log: () => {}, provider: {
      kind: "sim",
      async send(request) {
        if (request.idempotencyKey.startsWith("tn:ntf_")) texts.push(request.text);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    },
  });
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "peon:nyc", matchingEnabled: false }],
    adapter: (_, rt) => rt.app.id === "ntwrk" ? carrier : new BlooioAdapter({
      app: "peon", from: "+12125550393", clock, log: () => {},
      provider: { kind: "sim", async send(request) { return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }; } },
    }),
  });
  try {
    await service.start();
    const invite = await service.accounts.invite(APPS.ntwrk, phone);
    if (!invite) throw new Error("The invitation was missing");
    for (const app of [APPS.ntwrk, APPS.peon]) {
      const result = await service.accounts.join(app, { e164: phone, personId: invite.personId }, {
        firstName: "Ari", age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!result.ok) throw new Error(result.error);
    }
    const personId = invite.personId;
    const notify = service.notify!;
    const setPeon = (status: "paused" | "normal") => sql`update network.members set participation_state=${status}
      where person_id=${personId}::uuid and app_id='peon'`;
    const add = (id: string, urgency: "urgent" | "requested") => notify.add({
      personId, app: "peon", eventType: "information", subjectId: id, urgency, summary: `Your ${id} update is ready.`,
    }, clock.now() - 6 * MINUTE);
    await carrier.engaged(phone);
    const { item: proactive } = await add("hiring", "urgent");
    const { item: requested } = await add("requested", "requested");
    await setPeon("paused");
    const planned = await notify.plan(clock.now());
    expect.soft(planned.sends.map(plan => plan.itemIds)).toEqual([[requested.id]]);
    await setPeon("normal");
    const waiting = vi.spyOn(carrier, "deliver").mockResolvedValue([]);
    await service.notifyTick();
    waiting.mockRestore();
    const [staged] = await sql`select id, status from platform.outbound where left(id, 4)='ntf_' and app_id='ntwrk'`;
    expect(staged?.id).toBeTruthy();
    await setPeon("paused");
    await carrier.queue.drain();
    await service.notifyTick();
    const [result] = await sql`select status from platform.outbound where id=${staged.id}`;
    expect.soft(result.status).toBe("suppressed_ineligible");
    expect.soft(texts).toEqual([]);
    expect.soft((await notify.store.getDelivery(staged.id))?.countsTowardCap).toBe(false);
    expect.soft((await notify.store.unseen(personId, clock.now())).map(item => item.id)).toContain(proactive.id);
    expect.soft((await notify.store.pendingDeliveries(personId)).map(item => item.deliveryId)).not.toContain(staged.id);
    await setPeon("normal");
    await carrier.engaged(phone);
    await add("new", "urgent");
    await service.notifyTick();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("new update");
    expect(texts[0]).not.toContain("hiring update");
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
