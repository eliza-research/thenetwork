import { describe, expect, test } from "vitest";
import { lateArrivalDeliveryId, parseLateArrivalDeliveryId } from "../src/group-late-arrival.ts";

describe("net-late-delivery-blank-encode", () => {
  test("net-late-delivery-blank-encode", () => {
    expect(() => lateArrivalDeliveryId({ app: "friends", oppId: " ", meetingAt: 1, revision: 0, from: "m1", to: "m2" } as never)).toThrow(RangeError);
    const id = lateArrivalDeliveryId({ app: "friends", oppId: "o1", meetingAt: 1, revision: 0, from: "m1", to: "m2" } as never); expect(parseLateArrivalDeliveryId(id)?.oppId).toBe("o1");
  });
});
