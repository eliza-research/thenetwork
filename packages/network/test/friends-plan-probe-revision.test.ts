import { describe, expect, test } from "vitest";
import { friendsPlanProbeDeliveryKey } from "../src/friends-plan-time-choice.ts";

describe("friendsPlanProbeDeliveryKey", () => {
  test("a fractional, negative or non-finite revision keys as revision zero", () => {
    expect(friendsPlanProbeDeliveryKey("opp-1", 1.5, "member-1")).toBe("friends-plan-probe:opp-1:0:member-1");
    expect(friendsPlanProbeDeliveryKey("opp-1", -2, "member-1")).toBe("friends-plan-probe:opp-1:0:member-1");
    expect(friendsPlanProbeDeliveryKey("opp-1", Number.NaN, "member-1")).toBe("friends-plan-probe:opp-1:0:member-1");
    expect(friendsPlanProbeDeliveryKey("opp-1", 2, "member-1")).toBe("friends-plan-probe:opp-1:2:member-1");
  });
});
