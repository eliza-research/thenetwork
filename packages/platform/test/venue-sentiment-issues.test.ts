import { describe, expect, test } from "vitest";
import { recordVenueRejection, recordVenueVisit } from "../src/venue-store.ts";
function stubPool() {
  const calls: unknown[][] = [];
  const pool = Object.assign(
    ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      if (calls.length === 2) {
        return Promise.resolve([{ id: "visit_1", app_id: "ntwrk", member_id: "m1", venue_id: "v1", opportunity_id: null, visited_at: new Date(0), sentiment: "great", issues: ["loud"], closed_report: false }]);
      }
      return Promise.resolve([]);
    }) as never,
  );
  return { pool: pool as never, calls };
}
describe("venue sentiment and issues", () => {
  test("sentiment, issues and reason reach SQL normalised", async () => {
    const { pool, calls } = stubPool();
    await recordVenueVisit(pool, "ntwrk" as never, { id: "visit_1", memberId: "m1", venueId: "v1", visitedAt: 0, sentiment: " Great ", issues: [" Loud ", "loud", ""] });
    expect(calls[1]).toContain("great");
    expect(calls[1]).toContain(JSON.stringify(["loud"]));
    const second = stubPool();
    await recordVenueRejection(second.pool, "ntwrk" as never, { memberId: "m1", venueId: "v1", reason: "  too far ", rejectedAt: 0 });
    expect(second.calls[1]).toContain("too far");
  });
});
