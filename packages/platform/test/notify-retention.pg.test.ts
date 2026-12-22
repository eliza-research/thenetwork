// Canonical account erasure and Notify retention on real PostgreSQL; synthetic records only.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {afterAll, beforeAll, describe, expect, test} from "vitest";
import {DAY, SimClock} from "../../core/src/clock.ts";
import {Accounts} from "../src/accounts.ts";
import {APPS} from "../src/apps.ts";
import {PgPeopleStore} from "../src/pg-store.ts";
import {MemoryPeopleStore} from "../src/store.ts";
import {PgNotifyStore} from "../../notify/src/pg-store.ts";
import {NetworkService} from "../../network/service/service.ts";
import {purgeExpiredExternalRecCache} from "../../network/service/fallback.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

describe.skipIf(!pgAvailable)("canonical Notify erasure (PostgreSQL)", () => {
  let url: string, people: PgPeopleStore, notify: PgNotifyStore, accounts: Accounts;
  const now = Date.UTC(2026, 9, 9, 15), phone = "+12125550171";
  beforeAll(async () => {
    url = await migratedDb("notify_retention"); people = new PgPeopleStore(url); notify = new PgNotifyStore(people.sql);
    accounts = new Accounts(people, {hashKey: "synthetic-retention-fixture", now: () => now, apps: id => APPS[id]});
  }, 120_000);
  afterAll(async () => {await people?.close(); if (url) await dropDb(url);});

  // spec/platformRetention.md, "Retain the STOP hint count for its full window"
  test("rate cleanup retains each counter at its cutoff and removes older counters", async () => {
    const stopHintCutoff = now - 30 * DAY;
    const counters = [
      { bucket: "ordinary:keep", lastAt: now, retained: true },
      { bucket: "ordinary:expire", lastAt: now - 1, retained: false },
      { bucket: "stop_hint:keep", lastAt: stopHintCutoff, retained: true },
      { bucket: "stop_hint:expire", lastAt: stopHintCutoff - 1, retained: false },
    ];
    for (const store of [people, new MemoryPeopleStore()]) {
      for (const { bucket, lastAt } of counters) await store.hit(bucket, DAY, lastAt);
      await store.purge(now);
      for (const { bucket, lastAt, retained } of counters) {
        expect((await store.hit(bucket, DAY, lastAt)).count).toBe(retained ? 2 : 1);
      }
    }
  });

  test("app leave preserves other apps and STOP; full erasure waits for admitted writes and fences late references", async () => {
    const person = await accounts.createPerson(phone, "inbound_message", 28);
    const other = await accounts.createPerson("+12125550172", "inbound_message", 29);
    for (const app of ["love", "friendship"] as const) await people.putMembership({app, personId: person.id, memberId: `${app}_fixture`, state: "active", review: null, firstName: "Synthetic", profile: {}, joinedAt: now, leftAt: null});
    await people.putMembership({app: "friendship", personId: other.id, memberId: "other_fixture", state: "active", review: null, firstName: "Other", profile: {}, joinedAt: now, leftAt: null});
    await people.setMemberDomain({ personId: person.id, domain: "love", enabled: true, originBrand: "love", source: "onboarding", at: now });
    await people.setMemberDomain({ personId: person.id, domain: "friendship", enabled: true, originBrand: "friendship", source: "onboarding", at: now });
    await people.setMemberDomain({ personId: other.id, domain: "friendship", enabled: true, originBrand: "friendship", source: "onboarding", at: now });
    const add = async (personId: string, app: string, subjectId: string) => (await notify.addItem({personId, app, eventType: "fixture", subjectId, urgency: "normal", summary: `${subjectId} private fixture`}, now)).item;
    const a = await add(person.id, "love", "app-a"), b = await add(person.id, "friendship", "app-b"), outsider = await add(other.id, "friendship", "other-person");
    await notify.recordDelivery({deliveryId: "mixed", personId: person.id, itemIds: [a.id, b.id], target: "chatgpt", countsTowardCap: true, sentAt: now}, 2);
    await notify.insertToken({token: "T-ABCDEF", personId: person.id, itemIds: [a.id, b.id], issuedAt: now, expiresAt: now + 86400000});
    await notify.setActive(person.id, "chatgpt", true);
    await notify.setActive(other.id, "web", true);
    const signals = await notify.signals(person.id), otherSignals = await notify.signals(other.id);
    await expect(Promise.resolve(people.sql`select notify.forget_data(${person.id}, null)`)).rejects.toThrow("Notify full erasure requires canonical deletion");
    await expect(people.sql.begin(async tx => {await tx`select set_config('app.app_id', 'love', true)`; await tx`select notify.forget_data(${person.id}, 'love')`;})).rejects.toThrow("Notify app erasure requires canonical removal");
    await expect(people.sql.begin(async tx => {
      await tx.unsafe("set local role platform_service");
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`select notify.forget_data(${person.id}, 'love')`;
    })).rejects.toThrow("Notify app erasure requires canonical removal");
    await people.sql.begin(async tx => {
      await tx.unsafe("set local role network_service");
      await tx`select set_config('app.app_id', 'friendship', true)`;
      await tx`insert into notify.inbox_items (dedupe_key, person_id, app_id, event_type, subject_id, urgency, summary, created_at)
        values ('service-role-live', ${person.id}, 'friendship', 'fixture', 'service-role', 'normal', 'SERVICE_ROLE_FIXTURE', ${new Date(now)})`;
    });
    await people.putMembership({app: "ntwrk", personId: person.id, memberId: "pending_fixture", state: "invited", review: null, firstName: "Pending", profile: {}, joinedAt: null, leftAt: null});
    const pending = await add(person.id, "ntwrk", "pending");
    await accounts.leave(APPS.ntwrk, {e164: phone, personId: person.id});
    expect(await notify.getItems([pending.id])).toEqual([]);
    expect(await notify.signals(person.id)).toEqual(signals);
    await accounts.stop(APPS.love, {e164: phone, personId: person.id});
    const stopBefore = await people.consentEvents(phone, "friendship");
    await people.suppress(accounts.phoneHash(phone), "existing-fixture-suppression", now);
    await accounts.leave(APPS.love, {e164: phone, personId: person.id});
    expect((await notify.getItems([a.id, b.id])).map(item => item.id)).toEqual([b.id]);
    expect((await notify.getDelivery("mixed"))!.itemIds).toEqual([b.id]);
    expect((await notify.getToken("T-ABCDEF"))!.itemIds).toEqual([b.id]);
    expect(await notify.signals(person.id)).toEqual(signals);
    expect(await people.consentEvents(phone, "friendship")).toEqual(stopBefore);
    expect(await accounts.optedIn("friendship", phone)).toBe(false);
    expect(await people.isSuppressed(accounts.phoneHash(phone))).toBe(true);
    await expect(add(person.id, "love", "late-erased-app")).rejects.toThrow("Notify membership is unavailable");
    expect(await notify.recordDelivery({deliveryId: "late-a", personId: person.id, itemIds: [a.id], target: "chatgpt", countsTowardCap: false, sentAt: now}, 2)).toBe(false);
    expect(await notify.insertToken({token: "T-GHIJKL", personId: person.id, itemIds: [a.id], issuedAt: now, expiresAt: now + 1000})).toBe(false);
    expect((await notify.getItems([outsider.id])).map(item => item.id)).toEqual([outsider.id]);
    expect(await notify.signals(other.id)).toEqual(otherSignals);

    // The actual insert trigger holds the canonical person fence until its transaction commits.
    let entered!: () => void, resume!: () => void;
    const admitted = new Promise<void>(resolve => {entered = resolve;}), release = new Promise<void>(resolve => {resume = resolve;});
    const writing = people.sql.begin(async tx => {
      await tx`insert into notify.inbox_items (dedupe_key, person_id, app_id, event_type, subject_id, urgency, summary, created_at)
        values ('admitted-before-delete', ${person.id}, 'friendship', 'fixture', 'admitted', 'normal', 'PRIVATE_ADMITTED_FIXTURE', ${new Date(now)})`;
      entered(); await release;
    });
    await admitted;
    let erased = false;
    const deleting = people.deleteAll(person.id, phone, accounts.phoneHash(phone), now).then(() => {erased = true;});
    await sleep(20);
    expect(erased).toBe(false);
    resume(); await writing; await deleting;
    for (const table of ["inbox_items", "deliveries", "task_tokens", "surface_signals"]) {
      expect((await people.sql.unsafe(`select count(*)::int as n from notify.${table} where person_id = $1`, [person.id]))[0].n).toBe(0);
    }
    expect((await people.sql`select count(*)::int as n from platform.member_domains where person_id = ${person.id}::uuid`)[0].n).toBe(0);
    expect((await people.sql`select count(*)::int as n from platform.member_domains where person_id = ${other.id}::uuid`)[0].n).toBe(1);
    await expect(add(person.id, "friendship", "late-deleted-person")).rejects.toThrow("Notify membership is unavailable");
    await notify.setActive(person.id, "chatgpt", true);
    expect(await notify.signals(person.id)).toEqual([]);
    expect(await notify.getItems([outsider.id])).toHaveLength(1);
    expect(await notify.signals(other.id)).toEqual(otherSignals);
    expect(await people.isSuppressed(accounts.phoneHash(phone))).toBe(true);
  });
  // spec/notificationDispatch.md, "The sink receives only a recorded digest";
  // spec/models/notify.md leave preserves netDel/netDelCounts
  test("leaving one app keeps the person's weekly cap count", async () => {
    const person = await accounts.createPerson("+12125550173", "inbound_message", 30);
    for (const app of ["love", "friendship"] as const) await people.putMembership({app, personId: person.id, memberId: `${app}_cap_fixture`, state: "active", review: null, firstName: "Synthetic", profile: {}, joinedAt: now, leftAt: null});
    const add = async (app: string, subjectId: string) => (await notify.addItem({personId: person.id, app, eventType: "fixture", subjectId, urgency: "normal", summary: `${subjectId} private fixture`}, now)).item;
    const a = await add("love", "cap-a"), b = await add("friendship", "cap-b");
    await notify.recordDelivery({deliveryId: "cap-love", personId: person.id, itemIds: [a.id], target: "imessage", countsTowardCap: true, sentAt: now - 2 * DAY}, 2);
    await notify.recordDelivery({deliveryId: "cap-friendship", personId: person.id, itemIds: [b.id], target: "imessage", countsTowardCap: true, sentAt: now - DAY}, 2);
    expect(await notify.capSendsSince(person.id, now - 7 * DAY + 1)).toEqual([now - 2 * DAY, now - DAY]);
    await accounts.leave(APPS.love, {e164: "+12125550173", personId: person.id});
    // The Love item is erased, but both accepted texts still count toward the weekly cap.
    expect(await notify.getItems([a.id])).toEqual([]);
    expect(await notify.capSendsSince(person.id, now - 7 * DAY + 1)).toEqual([now - 2 * DAY, now - DAY]);
    // The bare ledger row is not a pending delivery and never settles as ignored.
    expect((await notify.pendingDeliveries(person.id)).map(d => d.deliveryId)).toEqual(["cap-friendship"]);
    await notify.expireDeliveries(now, now);
    expect((await notify.signals(person.id)).find(s => s.surface === "imessage")?.ignored ?? 0).toBe(1);
  });

  // spec/accountPrivacy.md, "The service completes each operation in its own scope"
  test("app leave and whole-account erasure remove scoped receipts and incoming photo relay records", async () => {
    const receiverPhone = "+12125550177";
    const receiver = await accounts.createPerson(receiverPhone, "inbound_message", 28);
    const sender = await accounts.createPerson("+12125550178", "inbound_message", 30);
    const received = new Date(now);
    const memberships = [
      { app: "love", personId: receiver.id, memberId: "erase_relay_receiver" },
      { app: "friendship", personId: receiver.id, memberId: "erase_receipt_receiver" },
      { app: "love", personId: sender.id, memberId: "erase_relay_sender" },
    ] as const;
    for (const membership of memberships) {
      await people.putMembership({ ...membership, state: "active", review: null, firstName: "Fixture", profile: {}, joinedAt: now, leftAt: null });
      await people.sql`insert into network.members(id,app_id,person_id,home_city,age)
        values(${membership.memberId},${membership.app},${membership.personId},'nyc',30)`;
      await people.sql`insert into platform.profile_suggestion_connection_receipts(request_nonce,request_hash,event_id,operation,app_id,person_id,member_id,user_id,organization_id,chat_id,connection_id,revoked_at)
        values(gen_random_uuid(),${"a".repeat(64)},'fixture','disconnect',${membership.app},${membership.personId},${membership.memberId},'user-fixture','org-fixture','chat-fixture','connection-fixture',${received})`;
    }
    const photo = "erasure_relay_photo";
    await people.sql`insert into platform.photos(id,person_id,app_id,storage_key,content_type,bytes,sha256,consent_version,created_at)
      values(${photo},${sender.id},'love','fixture/erasure-photo','image/jpeg',100,${"b".repeat(64)},'fixture',${received})`;
    await people.sql`insert into platform.photo_relay_items
      (id,app_id,sender_person_id,recipient_person_id,photo_id,thread_id,sender_member_id,recipient_member_id,content_sha256,
       content_type,content_bytes,consent_id,consented_at,expires_at,policy_version,policy_notice,notice,state)
      values(${`pri_${"c".repeat(32)}`},'love',${sender.id},${receiver.id},${photo},'fixture-thread',
        ${memberships[2].memberId},${memberships[0].memberId},${"b".repeat(64)},'image/jpeg',100,'fixture-consent',${received},
        ${new Date(now + 60_000)},'fixture','fixture','fixture','pending')`;

    const receipts = () => people.sql`select app_id,person_id from platform.profile_suggestion_connection_receipts order by app_id,person_id`;
    const incoming = () => people.sql`select id from platform.photo_relay_items where recipient_person_id=${receiver.id}`;
    const who = { e164: receiverPhone, personId: receiver.id };
    await accounts.leave(APPS.friendship, who);
    expect(await receipts()).toEqual(expect.arrayContaining([
      { app_id: "love", person_id: receiver.id }, { app_id: "love", person_id: sender.id },
    ]));
    expect(await receipts()).toHaveLength(2);
    expect(await incoming()).toHaveLength(1);

    await accounts.deleteAll(who);
    expect(await receipts()).toEqual([{ app_id: "love", person_id: sender.id }]);
    expect(await incoming()).toHaveLength(0);
    expect(await people.sql`select id from platform.photos where id=${photo}`).toEqual([{ id: photo }]);
  });

  // spec/accountPrivacy.md, "Erasure follows the authorized person across a number change"
  test("in-flight erasure follows the verified person and preserves a new owner of the original number", async () => {
    const oldPhone = "+12125550176", movedPhone = "+12125550177", app = APPS.friendship;
    const holder = await accounts.join(app, { e164: oldPhone, personId: null }, {
      firstName: "Original", age: 27, consent: { sms: true, wording: app.consent.text },
    });
    if (!holder.ok) throw new Error(`Fixture join refused: ${holder.error}`);
    const original = { e164: oldPhone, personId: holder.membership.personId };
    expect(await accounts.startNumberChange(app, original, movedPhone, true, async () => true)).toEqual({ ok: true });

    let entered!: () => void, resume!: () => void;
    const forgetting = new Promise<void>(resolve => { entered = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const erasing = new Accounts(people, { hashKey: "synthetic-retention-fixture", now: () => now, apps: id => APPS[id],
      hooks: { onForget: async () => { entered(); await release; } },
    });
    const pending = erasing.deleteAll(original);
    try {
      await forgetting;
      expect(await accounts.confirmNumberChange(original, async () => true)).toEqual({ ok: true, e164: movedPhone, personId: original.personId });
      const joined = await accounts.join(app, { e164: oldPhone, personId: null }, {
        firstName: "Current", age: 32, consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Replacement fixture join refused: ${joined.error}`);
      if (joined.membership.personId === original.personId) throw new Error("The fixture did not reassign the original number");
      resume();
      await pending;

      expect(await people.findPhone(oldPhone)).toMatchObject({ personId: joined.membership.personId });
      expect(await accounts.optedIn(app.id, oldPhone)).toBe(true);
      expect(await people.isSuppressed(accounts.phoneHash(oldPhone))).toBe(false);
      expect((await people.ageFloorRecord(accounts.phoneHash(oldPhone)))?.age).toBe(32);
      expect(await people.getPerson(original.personId)).toMatchObject({ deletedAt: now });
      expect(await people.memberships(original.personId)).toEqual([]);
      expect(await people.findPhone(movedPhone)).toBeUndefined();
      expect(await people.consentEvents(movedPhone, app.id)).toEqual([]);
      expect(await people.isSuppressed(accounts.phoneHash(movedPhone))).toBe(true);
      expect((await people.ageFloorRecord(accounts.phoneHash(movedPhone)))?.age).toBe(27);
      // The old identity cannot authorize a second erasure after the move and reassignment.
      expect(await accounts.deleteAll(original)).toBe(false);
      expect(await accounts.optedIn(app.id, oldPhone)).toBe(true);
    } finally {
      resume();
      await pending;
    }
  });

  test("complete erasure and ageLowered wipe work modes, entity tags, gig drafts/outcomes, exchange items, and external rec feedback", async () => {
    const clock = new SimClock(now);
    const service = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev", PLATFORM_HASH_KEY: "synthetic-retention-fixture" },
      networks: [{ id: "ntwrk:nyc" }, { id: "career:nyc" }, { id: "friendship:nyc" }],
      log: () => {},
    });
    await service.start();
    try {
      const targetPhone = "+12125550191";
      const bystanderPhone = "+12125550192";
      const loweredPhone = "+12125550193";

      const joinOn = async (phoneNum: string, appId: "ntwrk" | "career" | "friendship", name: string, age: number) => {
        const app = APPS[appId];
        if (app.joinMode === "invite") await service.accounts.invite(app, phoneNum);
        const existing = await service.accounts.personFor(phoneNum);
        const res = await service.accounts.join(app, { e164: phoneNum, personId: existing?.id ?? null }, {
          firstName: name,
          age,
          consent: { sms: true, wording: app.consent.text },
        });
        if (!res.ok) throw new Error(`Join failed (${appId}, ${phoneNum}): ${res.error}`);
        return res.membership;
      };

      const targetNtwrk = await joinOn(targetPhone, "ntwrk", "Target", 29);
      const targetCareer = await joinOn(targetPhone, "career", "Target", 29);
      const bystanderNtwrk = await joinOn(bystanderPhone, "ntwrk", "Bystander", 30);
      const bystanderCareer = await joinOn(bystanderPhone, "career", "Bystander", 30);
      const loweredNtwrk = await joinOn(loweredPhone, "ntwrk", "Lowered", 25);
      const loweredCareer = await joinOn(loweredPhone, "career", "Lowered", 25);

      // Seed platform.member_work_modes for all three people
      for (const pid of [targetNtwrk.personId, bystanderNtwrk.personId, loweredNtwrk.personId]) {
        await service.people.setWorkModes({
          personId: pid,
          modes: { jobsSeeking: true, gigsOffering: true, cofounderOpen: true },
          at: now,
        });
      }

      const nowDate = new Date(now);
      const expDate = new Date(now + 14 * DAY);

      // Seed network.entity_tags, exchange_items, external_rec_feedback on ntwrk
      await service.runtimeFor("ntwrk")!.scoped(async tx => {
        for (const [mId, ref, title] of [
          [targetNtwrk.memberId, "EX-AAAAAAAAAAAA", "Target camera lens"],
          [bystanderNtwrk.memberId, "EX-BBBBBBBBBBBB", "Bystander bike"],
          [loweredNtwrk.memberId, "EX-CCCCCCCCCCCC", "Lowered desk"],
        ] as const) {
          await tx`insert into network.entity_tags
              (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
            values
              ('ntwrk', ${mId}, 'member', ${mId}, 'interest:climbing', 'interest', 'has', 'soft', 'matchable', 'explicit_user', 1000, true, ${nowDate}, ${nowDate}),
              ('ntwrk', ${mId}, 'member', ${mId}, 'substance:craft_cocktails', 'substance', 'has', 'soft', 'matchable', 'explicit_user', 1000, true, ${nowDate}, ${nowDate})`;
          await tx`insert into network.exchange_items
              (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, price_cents, tags, status, renewal_count, expires_at, created_at, updated_at)
            values (${randomUUID()}::uuid, ${ref}, 'ntwrk', ${mId}, 'offering', 'items', 'items_general', 'paid_in_person', ${title}, ${title}, 'nyc', 5000, ${tx.array(["exchange:items"], "TEXT")}, 'active', 0, ${expDate}, ${nowDate}, ${nowDate})`;
          await tx`insert into network.external_rec_feedback
              (app_id, member_id, rec_id, provider, domain, city, tags, action, created_at)
            values
              ('ntwrk', ${mId}, ${`rec-ex-${mId}`}, 'simulated', 'exchange', 'nyc', ${tx.array(["exchange:items"], "TEXT")}, 'shown', ${nowDate}),
              ('ntwrk', ${mId}, ${`rec-fr-sim-${mId}`}, 'meetup', 'friendship', 'nyc', ${tx.array(["activity:climbing"], "TEXT")}, 'shown', ${nowDate}),
              ('ntwrk', ${mId}, ${`rec-fr-muni-${mId}`}, 'municipal_opendata', 'friendship', 'nyc', ${tx.array(["activity:climbing"], "TEXT")}, 'shown', ${nowDate})`;
        }
      });
      await service.people.putMembership({
        ...loweredNtwrk,
        profile: {
          ...loweredNtwrk.profile,
          lanesPreferences: { exchangeEnabled: true, publicTags: ["interest:climbing", "substance:craft_cocktails"] },
        },
      });

      // Seed network.career_gig_drafts and career_gig_outcomes (both scam_flagged=false and scam_flagged=true)
      await service.runtimeFor("career")!.scoped(async tx => {
        for (const [mId, ref] of [
          [targetCareer.memberId, "gig_aaaaaaaaaaaaaaaa"],
          [bystanderCareer.memberId, "gig_bbbbbbbbbbbbbbbb"],
          [loweredCareer.memberId, "gig_cccccccccccccccc"],
        ] as const) {
          await tx`insert into network.career_gig_drafts (app_id, member_id, reference, terms, staged_at)
            values ('career', ${mId}, ${ref}, ${{ categories: ["moving_help"], modes: ["onsite"], areas: ["brooklyn"], skills: [] }}::jsonb, ${nowDate})`;
          await tx`insert into network.entity_tags
              (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
            values ('career', ${mId}, 'member', ${mId}, 'skill:typescript', 'skill', 'has', 'soft', 'matchable', 'explicit_user', 1000, true, ${nowDate}, ${nowDate})`;
        }
        await tx`insert into network.opportunities (id, app_id, kind, state, city, objective)
          values
            ('opp-clean-target', 'career', 'intro', 'completed', 'nyc', 'Gig clean target'),
            ('opp-scam-target', 'career', 'intro', 'completed', 'nyc', 'Gig scam target'),
            ('opp-clean-bystander', 'career', 'intro', 'completed', 'nyc', 'Gig clean bystander')`;
        await tx`insert into network.career_gig_outcomes (id, app_id, opportunity_id, poster_id, worker_id, completed, on_time, scam_flagged, recorded_at)
          values
            (${randomUUID()}::uuid, 'career', 'opp-clean-target', ${targetCareer.memberId}, ${bystanderCareer.memberId}, true, true, false, ${nowDate}),
            (${randomUUID()}::uuid, 'career', 'opp-scam-target', ${targetCareer.memberId}, ${bystanderCareer.memberId}, false, false, true, ${nowDate}),
            (${randomUUID()}::uuid, 'career', 'opp-clean-bystander', ${bystanderCareer.memberId}, ${loweredCareer.memberId}, true, true, false, ${nowDate})`;
      });

      // 1. Full account deletion (deleteAll -> u.forget + platform deleteAll) erases all eligible rows for target
      expect(await service.accounts.deleteAll({ e164: targetPhone, personId: targetNtwrk.personId })).toBe(true);

      expect(await service.people.getWorkModes(targetNtwrk.personId)).toBeUndefined();
      expect(await service.people.getWorkModes(bystanderNtwrk.personId)).toMatchObject({ jobsSeeking: true, gigsOffering: true });

      await service.runtimeFor("ntwrk")!.scoped(async tx => {
        expect(await tx`select 1 from network.entity_tags where app_id='ntwrk' and member_id=${targetNtwrk.memberId}`).toHaveLength(0);
        expect(await tx`select 1 from network.exchange_items where app_id='ntwrk' and member_id=${targetNtwrk.memberId}`).toHaveLength(0);
        expect(await tx`select 1 from network.external_rec_feedback where app_id='ntwrk' and member_id=${targetNtwrk.memberId}`).toHaveLength(0);
        // Bystander rows intact
        expect(await tx`select 1 from network.entity_tags where app_id='ntwrk' and member_id=${bystanderNtwrk.memberId}`).toHaveLength(2);
        expect(await tx`select 1 from network.exchange_items where app_id='ntwrk' and member_id=${bystanderNtwrk.memberId}`).toHaveLength(1);
        expect(await tx`select 1 from network.external_rec_feedback where app_id='ntwrk' and member_id=${bystanderNtwrk.memberId}`).toHaveLength(3);
      });

      await service.runtimeFor("career")!.scoped(async tx => {
        expect(await tx`select 1 from network.entity_tags where app_id='career' and member_id=${targetCareer.memberId}`).toHaveLength(0);
        expect(await tx`select 1 from network.career_gig_drafts where app_id='career' and member_id=${targetCareer.memberId}`).toHaveLength(0);
        const remainingOutcomes = await tx<{ opportunity_id: string; scam_flagged: boolean }[]>`
          select opportunity_id, scam_flagged from network.career_gig_outcomes where app_id='career' order by opportunity_id`;
        // Clean target outcome deleted; scam_flagged=true target outcome and bystander outcome preserved
        expect(remainingOutcomes).toEqual([
          { opportunity_id: "opp-clean-bystander", scam_flagged: false },
          { opportunity_id: "opp-scam-target", scam_flagged: true },
        ]);
        expect(await tx`select 1 from network.career_gig_drafts where app_id='career' and member_id=${bystanderCareer.memberId}`).toHaveLength(1);
      });

      // 2. Age lowered to minor (16) strips work modes, adult tags, lanesPreferences, gig drafts/outcomes, exchange items, and non-municipal feedback
      const loweredPerson = await service.accounts.personFor(loweredPhone);
      await service.accounts.recordAge(loweredPhone, loweredPerson, 16);

      expect(await service.people.getWorkModes(loweredNtwrk.personId)).toBeUndefined();
      const scrubbedMembership = await service.people.getMembership(loweredNtwrk.personId, "ntwrk");
      expect((scrubbedMembership?.profile as Record<string, unknown>)?.lanesPreferences).toEqual({ publicTags: ["interest:climbing"] });
      await service.runtimeFor("ntwrk")!.scoped(async tx => {
        const remainingTags = await tx<{ tag_id: string }[]>`select tag_id from network.entity_tags where app_id='ntwrk' and member_id=${loweredNtwrk.memberId}`;
        expect(remainingTags.map(r => r.tag_id)).not.toContain("substance:craft_cocktails");
        expect(await tx`select 1 from network.exchange_items where app_id='ntwrk' and member_id=${loweredNtwrk.memberId}`).toHaveLength(0);
        const remainingFb = await tx<{ domain: string; provider: string }[]>`select domain, provider from network.external_rec_feedback where app_id='ntwrk' and member_id=${loweredNtwrk.memberId}`;
        expect(remainingFb).toEqual([{ domain: "friendship", provider: "municipal_opendata" }]);
      });
      await service.runtimeFor("career")!.scoped(async tx => {
        expect(await tx`select 1 from network.entity_tags where app_id='career' and member_id=${loweredCareer.memberId}`).toHaveLength(0);
        expect(await tx`select 1 from network.career_gig_drafts where app_id='career' and member_id=${loweredCareer.memberId}`).toHaveLength(0);
        expect(await tx`select 1 from network.career_gig_outcomes where app_id='career' and (poster_id=${loweredCareer.memberId} or worker_id=${loweredCareer.memberId})`).toHaveLength(0);
      });

      // 3. purgeExpiredExternalRecCache deletes expired rows using expires_at (Finding #4)
      await service.sql`insert into platform.external_rec_cache
          (cache_key, provider, city, domain, audience_ceiling, items, fetched_at, expires_at)
        values
          ('expired-key', 'simulated', 'nyc', 'friendship', 'all_ages', '[]'::jsonb, ${new Date(now - 2 * DAY)}, ${new Date(now - 1000)}),
          ('live-key', 'simulated', 'nyc', 'friendship', 'all_ages', '[]'::jsonb, ${nowDate}, ${new Date(now + DAY)})`;
      expect(await purgeExpiredExternalRecCache(service.sql, now)).toBe(1);
      expect(await service.sql`select cache_key from platform.external_rec_cache`).toEqual([{ cache_key: "live-key" }]);
    } finally {
      await service.close();
    }
  }, 60_000);

});
