// A staff rejection must take a published external event down. Before the fix,
// reviewExternalEvent set review_approved=false while leaving status='published',
// which violates external_events_publish_gate_check, so the update failed and the
// event stayed published with no staff takedown path.
import { expect, test } from "vitest";
import { HOUR, seedVenuesForCity } from "@thenetwork/core";
import { seedCity } from "../../../scripts/city-seed.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { PgMeetupStore } from "../service/meetup-store.ts";

test.skipIf(!pgAvailable)("rejecting a published external event cancels it and releases its venue hold", async () => {
  const url = await migratedDb("external_event_review_reject");
  const sql = new SQL(url);
  try {
    await seedCity(sql, "nyc");
    const venue = seedVenuesForCity("nyc")[0]!;
    const store = new PgMeetupStore(sql);
    const startAt = Date.now() + 48 * HOUR;
    const event = {
      city: "nyc", appId: "friends", source: "host_native", platform: "meetup",
      title: "Synthetic community table", interest: "social", venueId: venue.id,
      externalEventId: "meetup-reject-1",
      startAt, endAt: startAt + HOUR, anchorMemberId: "m-anchor-reject",
      confirmedNetworkAnchors: 1, confirmedNetworkTotal: 2, approvedExternalCap: 4,
      externalCrowdDisclosed: true, reviewApproved: true, status: "published",
    } as const;
    await store.upsertExternalEvent({ ...event, id: "ev-reject-published" });
    await store.reserveVenueConcurrentHold({
      venueId: venue.id, appId: "friends", opportunityId: "ext_event:ev-reject-published",
      headcount: 2, windowStart: startAt, windowEnd: startAt + HOUR,
    });

    const reviewed = await store.reviewExternalEvent("friends", "ev-reject-published", false, "fixture-reviewer");
    expect(reviewed).toMatchObject({ ok: true, event: { status: "cancelled", reviewApproved: false } });

    const [hold] = await sql`select status from platform.venue_concurrent_holds
      where opportunity_id = 'ext_event:ev-reject-published'`;
    expect(hold?.status).toBe("released");

    // A cancelled event takes no new RSVPs and is not polled as active.
    expect(await store.recordExternalEventRsvp({
      eventId: "ev-reject-published", externalEventId: "meetup-reject-1", platform: "meetup",
      guestExternalId: "guest-1", confirmedAdult18Plus: true, screeningAnswer: "yes, adult",
      providerStatus: "pending_approval", nowMs: Date.now(),
    })).toMatchObject({ ok: false, reason: "event_not_open" });
    expect((await store.listActiveMeetupExternalEvents(Date.now())).map(e => e.id))
      .not.toContain("ev-reject-published");
  } finally {
    await sql.close();
    await dropDb(url);
  }
});
