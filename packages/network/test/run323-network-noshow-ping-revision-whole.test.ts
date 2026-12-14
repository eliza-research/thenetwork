import { describe, expect, test } from "vitest";
import { noShowPingDeliveryKey } from "../src/meetup-coord.ts";

describe("network-noshow-ping-revision-whole", () => {
  test("network-noshow-ping-revision-whole", () => {
    expect(noShowPingDeliveryKey("m1", "u1" as never, 1.9)).toBe(noShowPingDeliveryKey("m1", "u1" as never, 1));
    expect(noShowPingDeliveryKey("m1", "u1" as never, NaN)).toBe(noShowPingDeliveryKey("m1", "u1" as never, 0));
    expect(noShowPingDeliveryKey("m1", "u1" as never, 2)).toContain(":2");
  });
});
