import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { deliveryIdFor } from "../../notify/src/scheduler.ts";
import { MemoryNotifyStore } from "../../notify/src/store.ts";
import type { MemberId } from "@thenetwork/core";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter, type Delivery, type Outbound } from "../service/channel.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { NetworkService } from "../service/service.ts";

class HeldBlooioAdapter extends BlooioAdapter {
  holdQueue = true;
  override async deliver(messages: Outbound[]): Promise<Delivery[]> {
    return this.holdQueue ? [] : super.deliver(messages);
  }
}

test.skipIf(!pgAvailable)("notifyRecipient and notifySink withhold digests while safety quarantine, staff hold, report carryover, restriction, review, or ban is active", async () => {
  const url = await migratedDb("network_notify_safety_plan");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 20, 18, 0));
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const app = APPS.friendship;
    const phone = "+12125550701";
    const joined = await service.accounts.join(app, { e164: phone, personId: null }, {
      firstName: "Ari", age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    if (!joined.ok) throw new Error(`join failed: ${joined.error}`);
    const { personId, memberId } = joined.membership;
    const notify = service.notify!;
    await notify.add({
      personId, app: app.id, eventType: "plan", subjectId: "safety-gate-plan",
      urgency: "requested", summary: "Dinner is confirmed.", expiresAt: clock.now() + 2 * DAY,
    }, clock.now());

    const assertWithheld = async (label: string) => {
      const plan = await notify.plan(clock.now());
      expect(plan.sends, `${label}: plan.sends should be empty`).toEqual([]);
      expect(plan.holds, `${label}: plan.holds should record unknown_recipient`).toEqual([{ personId, reason: "unknown_recipient" }]);
      await service.notifyTick();
      expect(await sql`select delivery_id from notify.deliveries where person_id=${personId}`, `${label}: no delivery row`).toEqual([]);
      expect(await sql`select id from network.messages where app_id=${app.id} and member_id=${memberId} and type='notify'`, `${label}: no notify message`).toEqual([]);
    };

    // Baseline eligible
    expect((await notify.plan(clock.now())).sends.map(s => s.personId)).toEqual([personId]);

    // 1. Active safety quarantine
    await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${personId}, 'safety_review', 'friendship', true, ${clock.now()})`;
    await assertWithheld("active quarantine");
    await sql`update platform.person_safety_quarantine set active=false, cleared_at=${clock.now()} where person_id=${personId}`;
    expect((await notify.plan(clock.now())).sends.map(s => s.personId)).toEqual([personId]);

    // 2. Active staff safety hold
    const decisionId = "00000000-0000-4000-8000-000000000701";
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${personId}::uuid, 'friendship', ${decisionId}::uuid, ${new Date(clock.now())})`;
    await assertWithheld("staff safety hold");
    await sql`delete from platform.staff_safety_holds where person_id=${personId}::uuid`;
    expect((await notify.plan(clock.now())).sends.map(s => s.personId)).toEqual([personId]);

    // 3. Report safety carryover
    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('friendship', 'friendship:nyc', 'rpt-701', ${personId}::uuid)`;
    await assertWithheld("report safety carryover");
    await sql`delete from platform.report_safety_carryovers where person_id=${personId}::uuid`;
    expect((await notify.plan(clock.now())).sends.map(s => s.personId)).toEqual([personId]);

    // 4. Membership under review
    await sql`update platform.memberships set review='recycled_number' where app_id='friendship' and person_id=${personId}::uuid`;
    await assertWithheld("membership review");
    await sql`update platform.memberships set review=null where app_id='friendship' and person_id=${personId}::uuid`;
    expect((await notify.plan(clock.now())).sends.map(s => s.personId)).toEqual([personId]);

    // 5. Restricted account / enrollment
    await sql`update network.members set account_status='restricted' where app_id='friendship' and id=${memberId}`;
    await assertWithheld("restricted member");
    await sql`update network.members set account_status='active' where app_id='friendship' and id=${memberId}`;
    await sql`update platform.memberships set state='restricted' where app_id='friendship' and person_id=${personId}::uuid`;
    await assertWithheld("restricted enrollment");
    await sql`update platform.memberships set state='active' where app_id='friendship' and person_id=${personId}::uuid`;
    expect((await notify.plan(clock.now())).sends.map(s => s.personId)).toEqual([personId]);

    // 6. Person ban
    await sql`insert into platform.bans (id, scope, person_id, reason, banned_by, at)
      values ('ban-701', 'person', ${personId}::uuid, 'safety', 'staff-1', ${new Date(clock.now())})`;
    await assertWithheld("person ban");
    await sql`delete from platform.bans where id='ban-701'`;

    // Once all safety restrictions clear, notifyTick commits cleanly.
    await service.notifyTick();
    expect(await sql`select delivery_id from notify.deliveries where person_id=${personId}`).toHaveLength(1);
    expect(await sql`select id from network.messages where app_id=${app.id} and member_id=${memberId} and type='notify'`).toHaveLength(1);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("notificationClaimCurrent suppresses queued transactional thread digests when quarantine, staff hold, report carryover, restriction, or review lands before delivery", async () => {
  const url = await migratedDb("network_notify_safety_claim");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 20, 18, 0));
  const sent: SendRequest[] = [];
  const adapters = new Map<string, HeldBlooioAdapter>();
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    adapter: (_net, rt) => {
      const adapter = new HeldBlooioAdapter({
        from: "+12125550199", clock, app: rt.app.id, log: () => {},
        provider: {
          kind: "sim",
          send: async request => {
            sent.push(request);
            return { providerMessageId: request.idempotencyKey, status: "sent" };
          },
        },
      });
      adapters.set(rt.app.id, adapter);
      return adapter;
    },
  });
  try {
    await service.start();
    const app = APPS.friendship;
    const runtime = service.runtimeFor("friendship")!;
    const adapter = adapters.get("friendship")!;
    const queue = adapter.queue;
    const fixtures = [];
    for (const [idx, phone] of ["+12125550711", "+12125550712", "+12125550713", "+12125550714", "+12125550715", "+12125550716"].entries()) {
      const joined = await service.accounts.join(app, { e164: phone, personId: null }, {
        firstName: `User${idx}`, age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`join ${phone} failed: ${joined.error}`);
      const { personId, memberId } = joined.membership;
      const { item } = await service.notify!.add({
        personId, app: app.id, eventType: "plan", subjectId: `claim-plan-${idx}`,
        urgency: "requested", summary: `Plan ${idx} is confirmed.`, expiresAt: clock.now() + 2 * HOUR,
      }, clock.now());
      await service.notifyTick();
      const deliveryId = deliveryIdFor(personId, [item.id]);
      expect(await queue.statusOf(deliveryId)).toBe("pending");
      await queue.inbound(phone);
      fixtures.push({ phone, personId, memberId, deliveryId });
    }
    const [quarantined, staffHeld, reportCarryover, reviewed, restricted, healthy] = fixtures;

    // Apply each safety gate AFTER enqueue and BEFORE drain/claim.
    await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${quarantined!.personId}, 'escalation', 'friendship', true, ${clock.now()})`;
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${staffHeld!.personId}::uuid, 'friendship', '00000000-0000-4000-8000-000000000712'::uuid, ${new Date(clock.now())})`;
    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('friendship', 'friendship:nyc', 'rpt-713', ${reportCarryover!.personId}::uuid)`;
    await sql`update platform.memberships set review='recycled_number' where app_id='friendship' and person_id=${reviewed!.personId}::uuid`;
    await sql`update network.members set account_status='restricted' where app_id='friendship' and id=${restricted!.memberId}`;

    adapter.holdQueue = false;
    await runtime.deliver();

    expect(sent.filter(r => r.idempotencyKey.startsWith("tn:ntf_")).map(r => r.idempotencyKey)).toEqual([`tn:${healthy!.deliveryId}`]);
    for (const blocked of [quarantined!, staffHeld!, reportCarryover!, reviewed!, restricted!]) {
      expect(await queue.statusOf(blocked.deliveryId), `blocked ${blocked.phone}`).toBe("suppressed_ineligible");
    }
    expect(await queue.statusOf(healthy!.deliveryId)).toBe("sent");
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("notifyRecipient skips a restricted or reviewed ntwrk membership and falls back to another eligible app", async () => {
  const url = await migratedDb("network_notify_safety_fallback");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 20, 18, 0));
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const phone = "+12125550721";
    const invite = await service.accounts.invite(APPS.ntwrk, phone);
    if (!invite) throw new Error("missing invite");
    const ntwrk = await service.accounts.join(APPS.ntwrk, { e164: phone, personId: invite.personId }, {
      firstName: "Ari", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    const friendship = await service.accounts.join(APPS.friendship, { e164: phone, personId: invite.personId }, {
      firstName: "Ari", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    if (!ntwrk.ok || !friendship.ok) throw new Error("joins failed");
    const personId = ntwrk.membership.personId;

    // Put ntwrk membership under review while friendship remains eligible.
    await sql`update platform.memberships set review='recycled_number' where app_id='ntwrk' and person_id=${personId}::uuid`;
    await service.notify!.add({
      personId, app: "friendship", eventType: "plan", subjectId: "fallback-plan",
      urgency: "requested", summary: "Your walk is tomorrow.", expiresAt: clock.now() + 2 * DAY,
    }, clock.now());
    await service.notifyTick();
    expect(await sql`select app_id from network.messages where type='notify'`).toEqual([{ app_id: "friendship" }]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("notifyRecipient skips a per-runtime report-held first app and falls back to another eligible app", async () => {
  const url = await migratedDb("network_notify_runtime_hold_fallback");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 20, 18, 0));
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const phone = "+12125550722";
    const invite = await service.accounts.invite(APPS.ntwrk, phone);
    if (!invite) throw new Error("missing invite");
    const ntwrk = await service.accounts.join(APPS.ntwrk, { e164: phone, personId: invite.personId }, {
      firstName: "Ari", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    const friendship = await service.accounts.join(APPS.friendship, { e164: phone, personId: invite.personId }, {
      firstName: "Ari", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    if (!ntwrk.ok || !friendship.ok) throw new Error("joins failed");
    const personId = ntwrk.membership.personId;

    // Place a per-runtime report hold on the first-visited ntwrk runtime only (without global trust hold/quarantine).
    const ntwrkRt = service.runtimeFor("ntwrk")!;
    await ntwrkRt.unitOfWork(net => {
      (net as any).reports.push({
        id: "rep-runtime-hold-1",
        reporterId: "other-member",
        subjectId: ntwrk.membership.memberId as MemberId,
        kind: "harassment",
        status: "open",
        met: true,
        source: "check_in",
        at: clock.now(),
      });
    });
    expect(ntwrkRt.net.recipientPolicy(ntwrk.membership.memberId as MemberId, "info", { proactive: false })).toEqual({ ok: false, reason: "held" });

    await service.notify!.add({
      personId, app: "friendship", eventType: "plan", subjectId: "runtime-hold-fallback",
      urgency: "requested", summary: "Your walk is confirmed.", expiresAt: clock.now() + 2 * DAY,
    }, clock.now());
    await service.notifyTick();
    expect(await sql`select app_id from network.messages where type='notify'`).toEqual([{ app_id: "friendship" }]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("notifySink non-PG path enforces restricted, review, left_at, and paused-for-proactive member checks", async () => {
  const url = await migratedDb("network_notify_nonpg_sink");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 20, 18, 0));
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const app = APPS.friendship;
    const rt = service.runtimeFor("friendship")!;
    const memStore = new MemoryNotifyStore();
    const sink = (service as any).notifySink(memStore);

    const cases: {
      name: string;
      phone: string;
      countsTowardCap: boolean;
      corrupt: (personId: string, memberId: string) => Promise<void>;
    }[] = [
      {
        name: "restricted",
        phone: "+12125550731",
        countsTowardCap: false,
        corrupt: async (_p, memberId) => {
          await sql`update network.members set account_status='restricted' where app_id='friendship' and id=${memberId}`;
        },
      },
      {
        name: "review",
        phone: "+12125550732",
        countsTowardCap: false,
        corrupt: async personId => {
          await sql`update platform.memberships set review='recycled_number' where app_id='friendship' and person_id=${personId}::uuid`;
        },
      },
      {
        name: "left_at",
        phone: "+12125550733",
        countsTowardCap: false,
        corrupt: async personId => {
          await sql`update platform.memberships set left_at=${new Date(clock.now())} where app_id='friendship' and person_id=${personId}::uuid`;
        },
      },
      {
        name: "paused_proactive",
        phone: "+12125550734",
        countsTowardCap: true,
        corrupt: async personId => {
          await sql`update platform.memberships set state='paused' where app_id='friendship' and person_id=${personId}::uuid`;
        },
      },
    ];

    for (const c of cases) {
      const joined = await service.accounts.join(app, { e164: c.phone, personId: null }, {
        firstName: "Ari", age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`join failed: ${joined.error}`);
      const { personId, memberId } = joined.membership;
      (service as any).notifyTargets.set(personId, { rt, memberId });
      await c.corrupt(personId, memberId);
      const deliveryId = `ntf_nonpg_${c.name}`;
      const ok = await sink.commit(
        { deliveryId, personId, to: c.phone, text: "Update", countsTowardCap: c.countsTowardCap },
        { id: deliveryId, personId, surface: "sms", eventIds: [], countsTowardCap: c.countsTowardCap, sentAt: clock.now(), status: "sent", text: "Update" },
        5,
      );
      expect(ok, `non-PG sink must block ${c.name}`).toBe(false);
    }

    expect(await sql`select id from network.messages where type='notify'`).toEqual([]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
