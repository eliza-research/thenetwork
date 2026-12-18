import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { seedCity } from "../../../scripts/city-seed.ts";
import { NetworkService } from "../service/service.ts";

const T = 60_000;
const WED_14_NYC = Date.UTC(2026, 9, 14, 18, 0, 0);

// spec/meetupCoordination.md, "Promote a co-anchor or cancel cleanly on anchor drop or low T-24h quorum":
// when one confirmed anchor still remains and the quorum cutoff does not apply, the event goes on.
describe.skipIf(!pgAvailable)("external event anchor leaves while a co-anchor remains", () => {
  let dbUrl = "";
  let sql!: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("ext_event_co_anchor_leave");
    sql = new SQL({ url: dbUrl, max: 6 });
    await seedCity(sql, "nyc");
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  }, T);

  test("the anchor leaving the app keeps the published event, its venue hold and the attendees' plan", async () => {
    const clock = new SimClock(WED_14_NYC);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      log: () => {},
    });
    await svc.start();
    try {
      const join = (e164: string, firstName: string, age: number) => svc.accounts.join(APPS.friendship, { e164, personId: null }, {
        firstName, age, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      const anchor = await join("+12125550186", "Eva", 28);
      const attendee = await join("+12125550187", "Dan", 29);
      expect(anchor.ok && attendee.ok).toBe(true);
      if (!anchor.ok || !attendee.ok) return;
      const venue = ALL_SEED_VENUES.find(v => v.city === "nyc" && v.walkInGroupCapacity >= 8)!;
      await svc.meetup.upsertVenue(venue);
      const startAt = clock.now() + 72 * HOUR;
      // Two confirmed Network anchors (the staff POST /external-events body accepts confirmedNetworkAnchors).
      await svc.meetup.upsertExternalEvent({
        id: "ev-co-anchor-1",
        city: "nyc",
        appId: "friendship",
        source: "host_native",
        platform: "luma",
        title: "East Village Board Games",
        venueId: venue.id,
        startAt,
        endAt: startAt + 2 * HOUR,
        anchorMemberId: anchor.membership.memberId,
        confirmedNetworkAnchors: 2,
        confirmedNetworkTotal: 3,
        approvedExternalCap: 4,
        externalCrowdDisclosed: true,
        reviewApproved: true,
        status: "draft",
      });
      const pub = await svc.meetup.publishExternalEvent("friendship", "ev-co-anchor-1", clock.now());
      expect(pub.ok).toBe(true);
      await svc.meetup.upsertMeetupArrival("friendship", {
        opportunityId: "ev-co-anchor-1",
        memberId: attendee.membership.memberId,
        state: "en_route",
        updatedAt: clock.now(),
      });
      const [heldBefore] = await sql<{ status: string }[]>`
        select status from platform.venue_concurrent_holds where opportunity_id = 'ext_event:ev-co-anchor-1'`;

      const person = await svc.accounts.personFor("+12125550186");
      expect(await svc.accounts.leave(APPS.friendship, { e164: "+12125550186", personId: person!.id })).toBe(true);

      const [event] = await sql<{ status: string; confirmed_network_anchors: number; confirmed_network_total: number }[]>`
        select status, confirmed_network_anchors, confirmed_network_total from platform.external_events where id = 'ev-co-anchor-1'`;
      const [heldAfter] = await sql<{ status: string }[]>`
        select status from platform.venue_concurrent_holds where opportunity_id = 'ext_event:ev-co-anchor-1'`;
      const cancelNotices = await sql<{ n: number }[]>`
        select count(*)::int as n from notify.inbox_items where subject_id = 'ext_quorum:ev-co-anchor-1'`;
      expect({
        status: event?.status,
        anchors: event?.confirmed_network_anchors,
        total: event?.confirmed_network_total,
        hold: heldAfter?.status ?? null,
        cancelNotices: cancelNotices[0]?.n,
      }).toEqual({ status: "published", anchors: 1, total: 2, hold: heldBefore?.status ?? null, cancelNotices: 0 });
    } finally {
      await svc.close();
    }
  }, T);
});
