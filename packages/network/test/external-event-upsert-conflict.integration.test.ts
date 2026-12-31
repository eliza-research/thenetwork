// Re-upserting an external event id must not rewrite its lifecycle. The
// proactive hybrid route re-upserts a deterministic id
// (`hybrid:<app>:<city>:<day>:<member>`) on every tick with
// status='pending_review' and reviewApproved=false, and the admin
// create route accepts a client-supplied id. Before the fix the
// on-conflict update overwrote app_id/status/review_approved
// unconditionally, so a tick demoted a published, approved event back
// to pending_review (moving its start time), a staff-rejected
// (cancelled) event was resurrected, and an id from another app could
// be taken over.
import { expect, test } from "vitest";
import { HOUR, seedVenuesForCity } from "@thenetwork/core";
import { seedCity } from "../../../scripts/city-seed.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { PgMeetupStore } from "../service/meetup-store.ts";

test.skipIf(!pgAvailable)("re-upsert cannot demote, resurrect, or cross apps", async () => {
  const url = await migratedDb("external_event_upsert_conflict");
  const sql = new SQL(url);
  try {
    await seedCity(sql, "nyc");
    const venue = seedVenuesForCity("nyc")[0]!;
    const store = new PgMeetupStore(sql);
    const startAt = Date.now() + 72 * HOUR;
    const published = {
      id: "hybrid:friends:nyc:2026-12-17:m-anchor",
      city: "nyc", appId: "friends", source: "host_native", platform: "luma",
      title: "Synthetic community table", interest: "social", venueId: venue.id,
      startAt, endAt: startAt + 2 * HOUR, anchorMemberId: "m-anchor",
      confirmedNetworkAnchors: 1, confirmedNetworkTotal: 2, approvedExternalCap: 4,
      externalCrowdDisclosed: true, reviewApproved: true, status: "published",
    } as const;
    await store.upsertExternalEvent(published);

    // The next proactive tick re-upserts the same deterministic id as a
    // fresh pending_review proposal with a later start time.
    const tick = await store.upsertExternalEvent({
      ...published, title: "Moved table", startAt: startAt + 24 * HOUR,
      endAt: startAt + 26 * HOUR, confirmedNetworkTotal: 1,
      reviewApproved: false, status: "pending_review",
    });
    expect(tick).toMatchObject({ status: "published", reviewApproved: true, title: "Synthetic community table" });
    expect(tick.startAt).toBe(startAt);

    // A cancelled (staff-rejected) event must not be resurrected into
    // pending_review by a later tick with the same deterministic id.
    const cancelled = { ...published, id: "hybrid:friends:nyc:2026-12-17:m-rejected", reviewApproved: false, status: "cancelled" } as const;
    await store.upsertExternalEvent(cancelled);
    const resurrect = await store.upsertExternalEvent({
      ...cancelled, reviewApproved: false, status: "pending_review",
    });
    expect(resurrect.status).toBe("cancelled");

    // The same id under another app must not take the row over.
    await expect(store.upsertExternalEvent({
      ...published, appId: "slop", reviewApproved: false, status: "pending_review",
    })).rejects.toThrow(/another app/);
    const [row] = await sql`select app_id from platform.external_events where id = ${published.id}`;
    expect(row?.app_id).toBe("friends");

    // Draft/pending rows still update in place (the normal proposal path).
    const draft = { ...published, id: "ev-upsert-draft", reviewApproved: false, status: "pending_review" } as const;
    await store.upsertExternalEvent(draft);
    const updated = await store.upsertExternalEvent({ ...draft, title: "Renamed draft" });
    expect(updated).toMatchObject({ status: "pending_review", title: "Renamed draft" });
  } finally {
    await sql.close();
    await dropDb(url);
  }
});
