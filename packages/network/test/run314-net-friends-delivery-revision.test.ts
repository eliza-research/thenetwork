import { describe, expect, test } from "vitest";
import { friendsPlanProbeDeliveryKey } from "../src/friends-plan-time-choice.ts";

describe("net-friends-delivery-revision", () => {
  test("net-friends-delivery-revision", () => {
    expect(friendsPlanProbeDeliveryKey("opp1", NaN, "m1")).toBe(friendsPlanProbeDeliveryKey("opp1", 0, "m1"));
    expect(friendsPlanProbeDeliveryKey("opp1", 2.9, "m1")).toBe(friendsPlanProbeDeliveryKey("opp1", 2, "m1"));
    expect(friendsPlanProbeDeliveryKey("opp1", 3, "m1")).not.toBe(friendsPlanProbeDeliveryKey("opp1", 2, "m1"));
  });
});
