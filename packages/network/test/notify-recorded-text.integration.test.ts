import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { OutboundQueue, recipientWindowHasher } from "../../blooio/src/outbound-queue.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { PgNotifyStore } from "../../notify/src/pg-store.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { APPS } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { deliveryIdFor, Notifier } from "../../notify/src/scheduler.ts";
import { queuePolicy } from "../../notify/src/wiring.ts";
import { dropDb, emptyDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";

test.skipIf(!pgAvailable)("SD-095: activity after a queue retry counts before the next notification sweep", async () => {
  const url = await migratedDb("notify_queue_activity");
  const sql = new SQL(url);
  const store = new PgNotifyStore(sql);
  const people = new PgPeopleStore(sql);
  const clock = new SimClock(Date.UTC(2026, 10, 18, 16));
  const now = () => clock.now();
  const to = "+12125550195";
  const accounts = new Accounts(people, { hashKey: "synthetic-sd095-fixture", now, apps: id => APPS[id] });
  try {
    const { id: personId } = await accounts.createPerson(to, "inbound_message", 30);
    const memberId = "friends_sd095";
    await people.putMembership({ app: "friends", personId, memberId, state: "active", review: null, firstName: "Synthetic", profile: {}, joinedAt: now(), leftAt: null });
    await sql`insert into network.members (app_id, id, person_id, name, home_city, age, account_status)
      values ('friends', ${memberId}, ${personId}, 'Synthetic', 'nyc', 30, 'active')`;
    const notifier = new Notifier(store, { get: () => ({ personId, to, timeZone: "America/New_York",
      prefs: { channel: "sms", explicit: "claude" }, proactiveAllowed: true }) });
    notifier.setAssistantUpdatesLookup(async () => ["claude"]);
    await notifier.setActive(personId, "claude", true);
    const queue = new OutboundQueue({
      sql, clock, app: "friends", line: "+12125550100", recipientWindowKey: recipientWindowHasher("synthetic-digest-test"),
      provider: { kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }) },
      checks: { live: () => true, recipient: queuePolicy(notifier, clock) },
      leakAllow: ["https://ntwrk.party", "ntwrk.party"],
    });
    const stage = async (subjectId: string) => {
      await notifier.add({ personId, app: "friends", eventType: "plan", subjectId, urgency: "normal", summary: "A plan is ready." }, now() - 5 * HOUR);
      const { sent } = await notifier.dispatch(now(), {
        commit: (plan, record, cap) => sql.begin(async tx => {
          if (!await store.recordDeliveryIn(tx, record, cap, true)) return false;
          await queue.enqueue(tx, [{ id: record.deliveryId, memberId, to, kind: "proactive", text: plan.text, timeZone: plan.timeZone }]);
          return true;
        }),
      });
      expect(sent).toHaveLength(1);
      const plan = sent[0]!;
      expect(plan.token).toBeDefined();
      expect((await store.getDelivery(plan.deliveryId))?.queueState).toBe("queued");
      await queue.setLineSafety("review");
      await queue.drain();
      expect(await queue.statusOf(plan.deliveryId)).toBe("retry_scheduled");
      expect(await store.pendingDeliveries(personId)).toEqual([]);
      await queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await queue.drain();
      expect(await queue.statusOf(plan.deliveryId)).toBe("sent");
      return plan;
    };
    const token = await stage("token");
    expect(await notifier.redeemSubjects(personId, "claude", token.token!, now())).toEqual(["token"]);
    expect.soft(await store.getDelivery(token.deliveryId)).toMatchObject({ outcome: "acted", sentAt: now() });
    const thread = await stage("thread");
    await notifier.threadReply(personId, "sms", now() - MINUTE);
    expect((await store.getDelivery(thread.deliveryId))?.outcome).toBeUndefined();
    await notifier.threadReply(personId, "sms", now());
    expect.soft(await store.getDelivery(thread.deliveryId)).toMatchObject({ outcome: "acted", sentAt: now() });
    await store.reconcileQueue();
    await notifier.sweep(now() + 4 * DAY);
    expect((await store.signals(personId)).find(signal => signal.surface === "claude")).toMatchObject({ acted: 1, ignored: 0 });
    expect((await store.signals(personId)).find(signal => signal.surface === "sms")).toMatchObject({ acted: 1, ignored: 0 });
  } finally {
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable).each(["current", "upgrade"])("SD-095: only definitive unsent queue outcomes release the cap and none score a surface (%s)", async mode => {
  const url = await migratedDb("notify_queue_reservations");
  const sql = new SQL(url);
  const store = new PgNotifyStore(sql);
  const now = Date.UTC(2026, 10, 18, 16);
  const people = new PgPeopleStore(sql);
  const accounts = new Accounts(people, { hashKey: "synthetic-digest-reservations", now: () => now, apps: id => APPS[id] });
  const pending = ["missing", "pending", "parked_leak_review", "failed_unknown", "unknown_acceptance", "accepted"];
  const unsent = ["expired", "failed", "refused_person_cap", "suppressed_ineligible", "dropped_leak_review"];
  try {
    const { id: personId } = await accounts.createPerson("+12125550196", "inbound_message", 30);
    const memberId = "friends_sd095_control";
    await people.putMembership({ app: "friends", personId, memberId, state: "active", review: null, firstName: "Synthetic", profile: {}, joinedAt: now, leftAt: null });
    const notifier = new Notifier(store, { get: () => undefined });
    if (mode === "upgrade") pending.shift();
    const rows = [...pending, ...unsent];
    const ids = new Map<string, string>();
    for (const status of rows) {
      const { item } = await notifier.add({ personId, app: "friends", eventType: "plan", subjectId: status, urgency: "normal", summary: "A plan changed." }, now);
      const deliveryId = deliveryIdFor(personId, [item.id]);
      ids.set(status, deliveryId);
      await sql.begin(async tx => {
        expect(await store.recordDeliveryIn(tx, { personId, deliveryId, itemIds: [item.id], target: "claude", countsTowardCap: true, sentAt: now }, rows.length, true)).toBe(true);
        if (status === "missing") return;
        const at = new Date(now);
        await tx`insert into platform.outbound
          (id,app_id,member_id,line,to_address,kind,body,fingerprint,time_zone,status,next_attempt_at,created_at,updated_at)
          values (${deliveryId},'friends',${memberId},'+12125550100','+12125550196','proactive','A plan changed.',${deliveryId},
            'America/New_York',${status},${at},${at},${at})`;
      });
    }
    if (mode === "upgrade") {
      await sql`alter table notify.deliveries drop column queue_state`;
      await store.migrate();
      await store.migrate();
    }
    expect(await store.capSendsSince(personId, now)).toHaveLength(rows.length);
    await store.reconcileQueue();
    await store.reconcileQueue();
    expect(await store.capSendsSince(personId, now)).toHaveLength(pending.length);
    expect(await store.pendingDeliveries(personId)).toEqual([]);
    expect(await store.peopleWithPending(now)).not.toContain(personId);
    await notifier.threadReply(personId, "sms", now + HOUR);
    await notifier.sweep(now + 4 * DAY);
    for (const [status, id] of ids) {
      const delivery = await store.getDelivery(id);
      expect(delivery, status).toMatchObject({ queueState: pending.includes(status) ? "queued" : "unsent", countsTowardCap: pending.includes(status) });
      expect(delivery?.outcome, status).toBeUndefined();
    }
    expect((await store.signals(personId)).every(s => s.ignored === 0 && s.acted === 0)).toBe(true);
    const updates = await notifier.readUpdates(personId, "web", now + 4 * DAY, undefined, { app: "friends" });
    expect(updates.map(item => item.subjectId).sort()).toEqual([...rows].sort());
  } finally {
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("SD-095: a standalone notification store needs no provider schema", async () => {
  const url = await emptyDb("notify_without_outbox");
  const store = new PgNotifyStore(url);
  const at = Date.UTC(2026, 10, 18, 16);
  try {
    await store.migrate();
    expect(await store.sql`select to_regclass('platform.outbound') as outbox`).toEqual([{ outbox: null }]);
    const notifier = new Notifier(store, { get: () => undefined });
    await notifier.recordSent({ personId: "standalone", app: "friends", eventType: "plan", subjectId: "walk", urgency: "normal", summary: "A walk is planned." },
      { deliveryId: "net:walk", channel: "imessage", countsTowardCap: true, sentAt: at });
    await notifier.threadReply("standalone", "imessage", at - MINUTE);
    expect((await store.getDelivery("net:walk"))?.outcome).toBeUndefined();
    await notifier.threadReply("standalone", "imessage", at + MINUTE);
    expect((await store.getDelivery("net:walk"))?.outcome).toBe("acted");
  } finally {
    await store.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("SD-151: a Network text whose delivery write fails is never left pending for the scheduler", async () => {
  const url = await migratedDb("network_notify_recorded_text");
  const sql = new SQL(url);
  const store = new PgNotifyStore(url);
  const people = new PgPeopleStore(url);
  const notifier = new Notifier(store, { get: () => undefined });
  const now = Date.UTC(2026, 10, 18, 16);
  const accounts = new Accounts(people, { hashKey: "synthetic-sd151-fixture", now: () => now, apps: id => APPS[id] });
  const person = await accounts.createPerson("+12125550151", "inbound_message", 30);
  await people.putMembership({ app: "friends", personId: person.id, memberId: "friends_sd151", state: "active", review: null, firstName: "Synthetic", profile: {}, joinedAt: now, leftAt: null });
  const input = { personId: person.id, app: "friends", eventType: "reminder", subjectId: "walk-sd151", urgency: "normal" as const, summary: "The walk is tomorrow." };
  const delivery = { deliveryId: "net:walk-sd151", channel: "imessage" as const, countsTowardCap: true, sentAt: now };
  try {
    await sql.unsafe(`create function notify.sd151_fail() returns trigger language plpgsql as $$
      begin if new.delivery_id = 'net:walk-sd151' then raise exception 'delivery write failed'; end if; return new; end $$`);
    await sql.unsafe(`create trigger sd151_fail before insert on notify.deliveries for each row execute function notify.sd151_fail()`);
    await expect(notifier.recordSent(input, delivery)).rejects.toThrow("delivery write failed");
    expect(await store.peopleWithPending(now + 1)).not.toContain(person.id);

    await sql.unsafe(`drop trigger sd151_fail on notify.deliveries`);
    const r = await notifier.recordSent(input, delivery);
    expect(r.item.notifiedAt).toBeUndefined();
    const [row] = await sql`select notified_at, delivery_id from notify.inbox_items where person_id = ${person.id}`;
    expect([new Date(row.notified_at).getTime(), row.delivery_id]).toEqual([now, "net:walk-sd151"]);
    expect(await store.peopleWithPending(now + 1)).not.toContain(person.id);
  } finally {
    await store.close();
    await people.close();
    await sql.close();
    await dropDb(url);
  }
});
