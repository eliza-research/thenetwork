import { describe, expect, test } from "vitest";
import { lateArrivalDeliveryId, parseLateArrivalDeliveryId } from "../src/group-late-arrival.ts";

describe("late-delivery-fractional", () => {
  test("late-delivery-fractional", () => {
    expect(() => lateArrivalDeliveryId({ app: "ntwrk", oppId: "o1", meetingAt: 1.5, revision: 0, from: "a", to: "b" } as never)).toThrow(RangeError);
    const id = lateArrivalDeliveryId({ app: "ntwrk", oppId: "o1", meetingAt: 1000, revision: 2, from: "a", to: "b" } as never);
    expect(parseLateArrivalDeliveryId(id)?.meetingAt).toBe(1000);
  });
});
