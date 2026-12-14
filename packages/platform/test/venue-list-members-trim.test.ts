import { describe, expect, test } from "vitest";
import { listRejectedVenueIds, listVisitedVenueIds } from "../src/venue-store.ts";
function stubPool() {
  const calls: unknown[][] = [];
  const pool = Object.assign(
    ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return Promise.resolve(calls.length === 1 ? [] : [{ venue_id: "v1" }]);
    }) as never,
    { array: (v: unknown) => v },
  );
  return { pool, calls };
}
describe("venue list member id trimming", () => {
  test("padded, duplicate and blank member ids query once, clean", async () => {
    for (const list of [listVisitedVenueIds, listRejectedVenueIds]) {
      const { pool, calls } = stubPool();
      const out = await list(pool as never, "ntwrk" as never, [" m1 ", "m1", "", "  ", " m2 "]);
      expect(out).toEqual(["v1"]);
      expect(calls[1]?.[1]).toEqual(["m1", "m2"]);
    }
  });
  test("all-blank member ids return empty without querying", async () => {
    const { pool, calls } = stubPool();
    expect(await listVisitedVenueIds(pool as never, "ntwrk" as never, [" ", ""])).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
