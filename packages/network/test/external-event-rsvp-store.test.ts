import { describe, expect, it } from "vitest";
import { recordExternalEventRsvp } from "../service/meetup-store.ts";

// recordExternalEventRsvp guards on guestExternalId.trim() but historically stored the
// untrimmed value, so a direct caller passing a padded id could create a row that does not
// key-match the normalized form produced by normalizeMeetupRsvpPoll. The store now trims once.
type CapturedQuery = { sql: string; values: unknown[] };

function fakeSql(captured: CapturedQuery[]) {
  const fn = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    captured.push({ sql: text, values });
    if (text.includes("from platform.external_events")) {
      return Promise.resolve([{ id: "evt1", status: "published", approved_external_cap: 100 }]);
    }
    if (text.includes("count(*)")) {
      return Promise.resolve([{ n: 0 }]);
    }
    return Promise.resolve([]);
  };
  return fn as unknown as Parameters<typeof recordExternalEventRsvp>[0];
}

describe("recordExternalEventRsvp trims the guest id once", () => {
  it("rejects a whitespace-only guest id before touching the database", async () => {
    const captured: CapturedQuery[] = [];
    const res = await recordExternalEventRsvp(fakeSql(captured), {
      eventId: "evt1",
      externalEventId: "ext1",
      platform: "luma",
      guestExternalId: "   ",
      providerStatus: "approved",
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("missing_guest_id");
    expect(captured).toHaveLength(0);
  });

  it("stores a padded guest id trimmed so it keys the normalized row", async () => {
    const captured: CapturedQuery[] = [];
    const res = await recordExternalEventRsvp(fakeSql(captured), {
      eventId: "evt1",
      externalEventId: "ext1",
      platform: "luma",
      guestExternalId: "  guest-123  ",
      firstName: "Ada",
      statedAge: 30,
      confirmedAdult18Plus: true,
      providerStatus: "approved",
    });
    expect(res.ok).toBe(true);
    const insert = captured.find(q => q.sql.includes("insert into platform.external_event_rsvps"));
    expect(insert).toBeDefined();
    // values: [rsvpId, eventId, platform, guestExternalId, firstName, statedAge, ...]
    expect(insert!.values[3]).toBe("guest-123");
    // No query may carry the padded form.
    expect(captured.some(q => q.values.includes("  guest-123  "))).toBe(false);
  });
});