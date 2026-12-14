import { describe, expect, test } from "vitest";
import { friendsPlanProbeDeliveryKey } from "../src/friends-plan-time-choice.ts";

describe("net-friends-delivery-blank-ids", () => {
  test("net-friends-delivery-blank-ids", () => {
    expect(() => friendsPlanProbeDeliveryKey(" ", 0, "m1")).toThrow(RangeError); expect(() => friendsPlanProbeDeliveryKey("o1", 1.5, "m1")).toThrow(RangeError);
    expect(friendsPlanProbeDeliveryKey("o1", 0, "m1")).toContain("o1");
  });
});
