import { describe, expect, test } from "vitest";
import { friendshipPlanProbeDeliveryKey } from "../src/friendship-plan-time-choice.ts";

describe("friendshipPlanProbeDeliveryKey revision", () => {
  test("a whole revision keeps its key", () => {
    expect(friendshipPlanProbeDeliveryKey("opp 1", 2, "m/1")).toBe(friendshipPlanProbeDeliveryKey("opp 1", 2, "m/1"));
    expect(friendshipPlanProbeDeliveryKey("opp", 2, "m")).not.toBe(friendshipPlanProbeDeliveryKey("opp", 3, "m"));
  });

  test("a fractional, negative or non-finite revision names the whole revision, not a second key", () => {
    expect(friendshipPlanProbeDeliveryKey("opp", 2.5, "m")).toBe(friendshipPlanProbeDeliveryKey("opp", 2, "m"));
    expect(friendshipPlanProbeDeliveryKey("opp", -1, "m")).toBe(friendshipPlanProbeDeliveryKey("opp", 0, "m"));
    expect(friendshipPlanProbeDeliveryKey("opp", Number.NaN, "m")).toBe(friendshipPlanProbeDeliveryKey("opp", 0, "m"));
    expect(friendshipPlanProbeDeliveryKey("opp", Number.POSITIVE_INFINITY, "m")).toBe(friendshipPlanProbeDeliveryKey("opp", 0, "m"));
  });
});
