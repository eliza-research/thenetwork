import { describe, expect, test } from "vitest";
import { getWorkIntro, listMeetupArrivals, upsertMeetupArrival, upsertWorkIntro } from "../src/venue-store.ts";
function stubPool() {
  const calls: unknown[][] = [];
  const pool = Object.assign(
    ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      if (calls.length === 2) {
        return Promise.resolve([{ id: values[0], app_id: values[1], opportunity_id: values[2], member_id: values[3], state: values[4], eta_mins: null, safe_cue: "", backup_venue_id: values[7], updated_at: 1000 }]);
      }
      return Promise.resolve([]);
    }) as never,
    { array: (v: unknown) => v },
  );
  return { pool, calls };
}
describe("venue arrival/intro trimming", () => {
  test("padded arrival ids reach SQL trimmed, including the composed id", async () => {
    const { pool, calls } = stubPool();
    const out = await upsertMeetupArrival(pool as never, "ntwrk" as never, {
      opportunityId: " opp1 ", memberId: " m1 ", state: "arrived", backupVenueId: " v1 ", updatedAt: 1000,
    } as never);
    expect(out.id).toBe("ntwrk:opp1:m1");
    expect(calls[1]?.slice(0, 4)).toEqual(["ntwrk:opp1:m1", "ntwrk", "opp1", "m1"]);
    expect(calls[1]).toContain("v1");
  });
  test("padded intro and read ids reach SQL trimmed", async () => {
    const { pool, calls } = stubPool();
    await listMeetupArrivals(pool as never, "ntwrk" as never, " opp1 ");
    await getWorkIntro(pool as never, "ntwrk" as never, " opp1 ");
    expect(calls[1]).toEqual(["ntwrk", "opp1"]);
    expect(calls[3]).toEqual(["ntwrk", "opp1"]);
  });
});
