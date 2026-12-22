import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";

test.skipIf(!pgAvailable)("proposeWarmSharedExternalEventPeers excludes quarantined, held, banned, age-failed, paused, onlyWhenAsked, and mutually blocked peers", async () => {
  const url = await migratedDb("network_warm_shared_event_peers_safety");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 20, 18, 0));
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }],
  });
  const runPass = (rt: NonNullable<ReturnType<NetworkService["runtimeFor"]>>) =>
    (service as unknown as { proposeWarmSharedExternalEventPeers(r: typeof rt): Promise<number> }).proposeWarmSharedExternalEventPeers(rt);
  try {
    await service.start();
    const app = APPS.friendship;
    const rt = service.runtimeFor("friendship")!;
    const joinAdult = async (phone: string, firstName: string) => {
      const res = await service.accounts.join(app, { e164: phone, personId: null }, {
        firstName, age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!res.ok) throw new Error(`join ${phone} failed: ${res.error}`);
      return res.membership;
    };
    const saveRec = async (memberId: string, recId: string) => {
      await sql`insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, tags, action, created_at)
        values ('friendship', ${memberId}, ${recId}, 'luma', 'social', 'nyc', array['music'], 'saved', ${new Date(clock.now())})`;
    };

    const anchor = await joinAdult("+12125550801", "Anchor");
    const quarantined = await joinAdult("+12125550802", "Quarantined");
    const staffHeld = await joinAdult("+12125550803", "StaffHeld");
    const carryover = await joinAdult("+12125550804", "Carryover");
    const banned = await joinAdult("+12125550805", "Banned");
    const ageFailFacet = await joinAdult("+12125550806", "AgeFailFacet");
    const ageCarryover = await joinAdult("+12125550807", "AgeCarryover");
    const paused = await joinAdult("+12125550808", "Paused");
    const onlyWhenAsked = await joinAdult("+12125550809", "OnlyWhenAsked");
    const blockedByPerson = await joinAdult("+12125550810", "BlockedPerson");
    const blockedByEdge = await joinAdult("+12125550811", "BlockedEdge");
    const healthyPeer = await joinAdult("+12125550812", "HealthyPeer");

    // Apply each safety/eligibility restriction
    await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${quarantined.personId}, 'safety_review', 'friendship', true, ${clock.now()})`;
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${staffHeld.personId}::uuid, 'friendship', '00000000-0000-4000-8000-000000000803'::uuid, ${new Date(clock.now())})`;
    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('friendship', 'friendship:nyc', 'rpt-804', ${carryover.personId}::uuid)`;
    await sql`insert into platform.bans (id, scope, person_id, reason, banned_by, at)
      values ('ban-805', 'person', ${banned.personId}::uuid, 'safety', 'staff-1', ${new Date(clock.now())})`;
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values ('friendship', 'f-age-fail-806', ${ageFailFacet.memberId}, 'fact', 'age check failed', array['verify:age:fail'], 'agent_private', 'said', 'staff', 1.0, 'confirmed', ${new Date(clock.now() - 1000)})`;
    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${ageCarryover.personId}::uuid, 'friendship')`;
    await sql`update network.members set participation_state='paused' where app_id='friendship' and id=${paused.memberId}`;
    await sql`update network.members set prefs=prefs || '{"onlyWhenAsked": true}'::jsonb where app_id='friendship' and id=${onlyWhenAsked.memberId}`;
    await sql`insert into platform.person_blocks (from_person, to_person, origin_app, at)
      values (${anchor.personId}::uuid, ${blockedByPerson.personId}::uuid, 'friendship', ${new Date(clock.now())})`;
    await sql`insert into network.edges (app_id, from_id, to_id, type, created_at)
      values ('friendship', ${anchor.memberId}, ${blockedByEdge.memberId}, 'blocked', ${new Date(clock.now())})`;

    // Pair anchor with each ineligible/blocked peer on separate rec_ids -> ZERO notifications allowed!
    const blockedPairs = [
      ["rec_quarantine", quarantined],
      ["rec_staff_hold", staffHeld],
      ["rec_report_carryover", carryover],
      ["rec_ban", banned],
      ["rec_age_fail_facet", ageFailFacet],
      ["rec_age_carryover", ageCarryover],
      ["rec_paused", paused],
      ["rec_only_when_asked", onlyWhenAsked],
      ["rec_person_block", blockedByPerson],
      ["rec_edge_block", blockedByEdge],
    ] as const;
    for (const [recId, peer] of blockedPairs) {
      await saveRec(anchor.memberId, recId);
      await saveRec(peer.memberId, recId);
    }

    expect(await runPass(rt)).toBe(0);
    expect(await sql`select subject_id from notify.inbox_items where event_type='shared_external_event_peer'`).toEqual([]);

    // Positive control: two healthy unblocked adults saving the same event BOTH get notified.
    await saveRec(anchor.memberId, "rec_healthy_pair");
    await saveRec(healthyPeer.memberId, "rec_healthy_pair");
    expect(await runPass(rt)).toBe(2);
    const items = await sql<{ subject_id: string }[]>`
      select subject_id from notify.inbox_items where event_type='shared_external_event_peer' order by subject_id`;
    expect(items.map(i => i.subject_id).sort()).toEqual([
      `ext_peer:rec_healthy_pair:${anchor.memberId}`,
      `ext_peer:rec_healthy_pair:${healthyPeer.memberId}`,
    ].sort());
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
