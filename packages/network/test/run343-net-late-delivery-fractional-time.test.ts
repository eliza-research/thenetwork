import { describe, expect, test } from "vitest";
import { lateArrivalDeliveryId, parseLateArrivalDeliveryId } from "../src/group-late-arrival.ts";

describe("net-late-delivery-fractional-time", () => {
  test("net-late-delivery-fractional-time", () => {
    const id = lateArrivalDeliveryId({ app: "friends", oppId: "opp-1", meetingAt: 1000.9, revision: 2.9, from: "a", to: "b" });
    expect(parseLateArrivalDeliveryId(id)).toEqual({ app: "friends", oppId: "opp-1", meetingAt: 1000, revision: 2, from: "a", to: "b" });
  });
});
