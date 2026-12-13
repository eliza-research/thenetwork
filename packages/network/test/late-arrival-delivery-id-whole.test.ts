import { describe, expect, it } from "vitest";
import { lateArrivalDeliveryId, parseLateArrivalDeliveryId } from "../src/group-late-arrival.ts";
describe("late-arrival delivery id", () => {
  it("fractional times and revisions still parse back", () => {
    const id = lateArrivalDeliveryId({ app: "ntwrk", oppId: "opp1", meetingAt: 1700000000000.5, revision: 1.9,
      from: "m1" as never, to: "m2" as never });
    expect(parseLateArrivalDeliveryId(id)).toMatchObject({ meetingAt: 1700000000000, revision: 1 });
  });
});
