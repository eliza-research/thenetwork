import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { seedCity } from "../db/city-seed.ts";
import { handleExternalEventAnchorDrop, publishExternalEvent } from "../service/meetup-store.ts";
import { NetworkService } from "../service/service.ts";

const T = 60_000;
const WED_14_NYC = Date.UTC(2026, 9, 14, 18, 0, 0);

describe("external event adult-safety SQL gates (unit)", () => {
  function captureSql(handler: (query: string) => unknown[]) {
    const queries: string[] = [];
    const render = (strings: TemplateStringsArray, values: unknown[]): string =>
      strings.reduce((acc, s, i) => {
        if (i >= values.length) return acc + s;
        const v = values[i];
        const piece = typeof v === "object" && v !== null && "__sql" in v ? String((v as { __sql: string }).__sql) : "?";
        return acc + s + piece;
      }, "");
    const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = render(strings, values);
      // Fragment calls (no leading SELECT/UPDATE/INSERT/DELETE/WITH) return composable SQL objects.
      if (!/^\s*(?:select|update|insert|delete|with)\b/i.test(q)) {
        return { __sql: q };
      }
      queries.push(q);
      return Promise.resolve(handler(q));
    }) as unknown as SQL;
    return { tx, queries };
  }

  test("publishExternalEvent checks anchor and both meetup_arrivals and confirmed participations for ageConflict, age_check_failed, quarantine, and active standing", async () => {
    const now = WED_14_NYC;
    const { tx, queries } = captureSql(q => {
      if (q.includes("from platform.external_events e")) {
        return [{
          id: "ev-u1",
          city: "nyc",
          app_id: "friendship",
          source: "host_native",
          platform: "luma",
          external_event_id: null,
          external_url: null,
          title: "Board Games",
          interest: "games",
          description: "",
          venue_id: "v1",
          backup_venue_id: null,
          is_public: true,
          start_at: new Date(now + 24 * HOUR),
          end_at: new Date(now + 26 * HOUR),
          anchor_member_id: "m-anchor",
          confirmed_network_anchors: 1,
          confirmed_network_total: 2,
          approved_external_cap: 4,
          hide_guest_list: true,
          approval_required: true,
          external_crowd_disclosed: true,
          review_approved: true,
          review_item_id: null,
          status: "draft",
          venue_is_public: true,
          venue_cap: 12,
          venue_status: "active",
        }];
      }
      if (q.includes("select true as ok from network.members m")) return [{ ok: true }];
      if (q.includes("from network.participations")) return [{ member_id: "m-minor-participant" }];
      return [];
    });

    const res = await publishExternalEvent(tx, "friendship", "ev-u1", now);
    expect(res).toEqual({ ok: false, reason: "publish_gate_rejected" });
    const anchorQuery = queries.find(q => q.includes("select true as ok from network.members m")) ?? "";
    const participantQuery = queries.find(q => q.includes("from network.participations")) ?? "";
    for (const q of [anchorQuery, participantQuery]) {
      expect(q).toContain("m.account_status = 'active' and not m.opted_out");
      expect(q).toContain("not a.age_check_failed and not a.teen_pool_barred");
      expect(q).toContain("greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)");
      expect(q).toContain("platform.person_safety_quarantine");
      expect(q).toContain("'verify:age:fail' = any(f.tags)");
    }
    expect(participantQuery).toContain("network.meetup_arrivals");
    expect(participantQuery).toContain("network.participations");
  });

  test("handleExternalEventAnchorDrop applies full adult-safety predicate to co-anchor backups and cancels when none qualify", async () => {
    const now = WED_14_NYC;
    const { tx, queries } = captureSql(q => {
      if (q.includes("from platform.external_events") && q.includes("for update")) {
        return [{
          id: "ev-u2",
          title: "Coffee Meetup",
          start_at: new Date(now + 48 * HOUR),
          platform: "luma",
          external_event_id: "evt-2",
          confirmed_network_anchors: 1,
          confirmed_network_total: 2,
        }];
      }
      if (q.includes("select distinct ma.member_id")) return [];
      if (q.includes("from platform.external_event_rsvps")) return [{ n: 2 }];
      return [];
    });

    const outcomes = await handleExternalEventAnchorDrop(tx, "friendship", "m-anchor", now);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.action).toBe("cancelled_no_anchor");
    const backupQuery = queries.find(q => q.includes("select distinct ma.member_id")) ?? "";
    expect(backupQuery).toContain("m.account_status = 'active' and not m.opted_out");
    expect(backupQuery).toContain("not a.age_check_failed and not a.teen_pool_barred");
    expect(backupQuery).toContain("greatest(a.birth_lower, a.floor_birth_lower) >= least(a.birth_upper, a.floor_birth_upper)");
    expect(backupQuery).toContain("platform.person_safety_quarantine");
    expect(backupQuery).toContain("'verify:age:fail' = any(f.tags)");
  });
});

describe.skipIf(!pgAvailable)("external event publish and co-anchor failover safety gates (PG16)", () => {
  let dbUrl = "";
  let sql!: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("ext_event_safety_gates");
    sql = new SQL({ url: dbUrl, max: 6 });
    await seedCity(sql, "nyc");
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  }, T);

  test("publishExternalEvent rejects ageConflict/failed-age-check/quarantined anchors and ineligible confirmed participations, and handleExternalEventAnchorDrop refuses to promote them", async () => {
    const clock = new SimClock(WED_14_NYC);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc", matchingEnabled: false }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      log: () => {},
    });
    await svc.start();
    try {
      const join = async (e164: string, firstName: string, age: number) => {
        const res = await svc.accounts.join(APPS.friendship, { e164, personId: null }, {
          firstName, age, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
        });
        if (!res.ok) throw new Error(`join failed for ${firstName}`);
        return { memberId: res.membership.memberId, personId: res.membership.personId, e164 };
      };

      const cleanAnchor = await join("+12125550401", "Alice", 28);
      const cleanBackup = await join("+12125550402", "Ben", 29);
      const conflictMember = await join("+12125550403", "Cara", 30);
      await svc.accounts.recordAge(conflictMember.e164, await svc.accounts.personFor(conflictMember.e164), 25);
      const failedAgeMember = await join("+12125550404", "Dan", 29);
      const rt = svc.runtimes.get("friendship:nyc")!;
      const reviewer = { id: "safety@test", roles: ["safety" as const], grants: [{ role: "safety" as const, app: "friendship" as const }], via: "sso" as const };
      expect(await svc.verify(reviewer, rt, failedAgeMember.memberId, "age", "fail", "id mismatch")).toEqual({ ok: true });
      const quarantinedMember = await join("+12125550405", "Eli", 30);
      await sql`
        insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${quarantinedMember.personId}, 'trust_hold', 'friendship', true, ${clock.now()})
      `;
      const minorMember = await join("+12125550406", "Finn", 16);

      const venue = ALL_SEED_VENUES.find(v => v.city === "nyc" && v.walkInGroupCapacity >= 8)!;
      await svc.meetup.upsertVenue(venue);
      const startAt = clock.now() + 48 * HOUR;
      const baseEvent = {
        city: "nyc",
        appId: "friendship" as const,
        source: "host_native" as const,
        platform: "luma" as const,
        title: "Board Game Table",
        venueId: venue.id,
        startAt,
        endAt: startAt + 2 * HOUR,
        confirmedNetworkAnchors: 1,
        confirmedNetworkTotal: 2,
        approvedExternalCap: 4,
        externalCrowdDisclosed: true,
        reviewApproved: true,
        status: "draft" as const,
      };

      // 1. publishExternalEvent rejects anchors with ageConflict, verify:age:fail, or safety quarantine.
      for (const [id, anchorMemberId] of [
        ["ev-anchor-conflict", conflictMember.memberId],
        ["ev-anchor-agefail", failedAgeMember.memberId],
        ["ev-anchor-quarantine", quarantinedMember.memberId],
      ] as const) {
        await svc.meetup.upsertExternalEvent({ ...baseEvent, id, anchorMemberId });
        expect(await svc.meetup.publishExternalEvent("friendship", id, clock.now())).toEqual({
          ok: false,
          reason: "publish_gate_rejected",
        });
      }

      // 2. publishExternalEvent rejects a clean anchor when a confirmed network.participations member is underage.
      const minorPartEv = "ev-confirmed-minor-part";
      await svc.meetup.upsertExternalEvent({ ...baseEvent, id: minorPartEv, anchorMemberId: cleanAnchor.memberId });
      await sql`
        insert into network.opportunities (app_id, id, kind, state, city, objective, created_at)
        values ('friendship', ${minorPartEv}, 'group', 'SCHEDULED', 'nyc', 'board games', ${new Date(clock.now())})
      `;
      await sql`
        insert into network.participations (app_id, opportunity_id, member_id, role, status)
        values ('friendship', ${minorPartEv}, ${minorMember.memberId}, 'participant', 'confirmed')
      `;
      expect(await svc.meetup.publishExternalEvent("friendship", minorPartEv, clock.now())).toEqual({
        ok: false,
        reason: "publish_gate_rejected",
      });

      // 3. handleExternalEventAnchorDrop refuses to promote ageConflict / verify:age:fail / quarantined backups,
      //    cancelling the event cleanly instead of assigning them as anchor_member_id even when quorum (>= 3) holds.
      const badBackupEv = "ev-failover-bad-backups";
      await svc.meetup.upsertExternalEvent({ ...baseEvent, id: badBackupEv, anchorMemberId: cleanAnchor.memberId });
      expect(await svc.meetup.publishExternalEvent("friendship", badBackupEv, clock.now())).toMatchObject({ ok: true });
      await sql`
        insert into platform.external_event_rsvps (id, event_id, platform, guest_external_id, first_name, stated_age, status)
        values ('rsvp-sg-bad-1', ${badBackupEv}, 'luma', 'g-sg-b1', 'G1', 27, 'approved'),
               ('rsvp-sg-bad-2', ${badBackupEv}, 'luma', 'g-sg-b2', 'G2', 28, 'approved')
      `;
      for (const bad of [conflictMember, failedAgeMember, quarantinedMember]) {
        await svc.meetup.upsertMeetupArrival("friendship", {
          opportunityId: badBackupEv,
          memberId: bad.memberId,
          state: "en_route",
          updatedAt: clock.now(),
        });
      }
      const droppedBad = await svc.handleExternalEventAnchorDrop("friendship", cleanAnchor.memberId);
      const badOutcome = droppedBad.find(o => o.eventId === badBackupEv);
      expect(badOutcome?.action).toBe("cancelled_no_anchor");
      const [evAfterBad] = await sql<{ status: string; anchor_member_id: string | null }[]>`
        select status, anchor_member_id from platform.external_events where id = ${badBackupEv}
      `;
      expect(evAfterBad).toEqual({ status: "cancelled_no_anchor", anchor_member_id: null });

      // 4. Clean adult backup is still promoted normally when quorum holds.
      const goodBackupEv = "ev-failover-good-backup";
      await svc.meetup.upsertExternalEvent({ ...baseEvent, id: goodBackupEv, anchorMemberId: cleanAnchor.memberId });
      expect(await svc.meetup.publishExternalEvent("friendship", goodBackupEv, clock.now())).toMatchObject({ ok: true });
      await sql`
        insert into platform.external_event_rsvps (id, event_id, platform, guest_external_id, first_name, stated_age, status)
        values ('rsvp-sg-good-1', ${goodBackupEv}, 'luma', 'g-sg-g1', 'G1', 27, 'approved'),
               ('rsvp-sg-good-2', ${goodBackupEv}, 'luma', 'g-sg-g2', 'G2', 28, 'approved')
      `;
      await svc.meetup.upsertMeetupArrival("friendship", {
        opportunityId: goodBackupEv,
        memberId: cleanBackup.memberId,
        state: "en_route",
        updatedAt: clock.now(),
      });
      const droppedGood = await svc.handleExternalEventAnchorDrop("friendship", cleanAnchor.memberId);
      const goodOutcome = droppedGood.find(o => o.eventId === goodBackupEv);
      expect(goodOutcome?.action).toBe("promoted_co_anchor");
      expect(goodOutcome?.newAnchorMemberId).toBe(cleanBackup.memberId);
    } finally {
      await svc.close();
    }
  }, T);
});
