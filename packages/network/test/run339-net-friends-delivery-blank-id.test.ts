import { describe, expect, test } from "vitest";
import { friendsPlanProbeDeliveryKey } from "../src/friends-plan-time-choice.ts";

describe("net-friends-delivery-blank-id", () => {
  test("net-friends-delivery-blank-id", () => {
    expect(() => friendsPlanProbeDeliveryKey("", 1, "m1")).toThrow();
    expect(() => friendsPlanProbeDeliveryKey("o1", 1, "  ")).toThrow();
    expect(friendsPlanProbeDeliveryKey("o1", 1, "m1")).toContain("o1:1:m1");
  });
});
