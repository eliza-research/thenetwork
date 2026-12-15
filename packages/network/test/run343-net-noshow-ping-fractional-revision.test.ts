import { describe, expect, test } from "vitest";
import { noShowPingDeliveryKey } from "../src/meetup-coord.ts";

describe("net-noshow-ping-fractional-revision", () => {
  test("net-noshow-ping-fractional-revision", () => {
    expect(noShowPingDeliveryKey("m1", "a", 1.9)).toBe(noShowPingDeliveryKey("m1", "a", 0));
    expect(noShowPingDeliveryKey("m1", "a", Number.NaN)).toBe(noShowPingDeliveryKey("m1", "a"));
    expect(noShowPingDeliveryKey("m1", "a", 2)).not.toBe(noShowPingDeliveryKey("m1", "a", 0));
  });
});
