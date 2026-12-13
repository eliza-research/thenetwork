import { describe, expect, test } from "vitest";
import { recordVenueRejection, recordVenueVisit } from "../src/venue-store.ts";
function stubPool() {
  const calls: unknown[][] = [];
  const pool = Object.assign(
    ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      if (calls.length === 2) {
        return Promise.resolve([{ id: values[0], app_id: values[1], member_id: values[2], venue_id: values[3], opportunity_id: values[4], visited_at: 1000, sentiment: null, issues: [], closed_report: false }]);
      }
      return Promise.resolve([]);
    }) as never,
    { array: (v: unknown) => v },
  );
  return { pool, calls };
}
describe("venue record trimming", () => {
  test("padded visit ids reach SQL trimmed, including the count update", async () => {
    const { pool, calls } = stubPool();
    const out = await recordVenueVisit(pool as never, "ntwrk" as never, {
      id: " visit1 ", memberId: " m1 ", venueId: " v1 ", opportunityId: " opp1 ", visitedAt: 1000,
    } as never);
    expect(out.id).toBe("visit1");
    expect(calls[1]?.slice(0, 5)).toEqual(["visit1", "ntwrk", "m1", "v1", "opp1"]);
    expect(calls[2]).toEqual(["v1"]);
  });
  test("padded rejection ids reach SQL trimmed", async () => {
    const { pool, calls } = stubPool();
    await recordVenueRejection(pool as never, "ntwrk" as never, {
      memberId: " m1 ", venueId: " v1 ", rejectedAt: 1000,
    } as never);
    expect(calls[1]?.slice(0, 3)).toEqual(["ntwrk", "m1", "v1"]);
  });
});
