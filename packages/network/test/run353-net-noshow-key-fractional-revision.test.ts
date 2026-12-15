import { describe, expect, test } from "vitest";
import { noShowPingDeliveryKey } from "../src/meetup-coord.ts";

describe("net-noshow-key-fractional-revision", () => {
  test("net-noshow-key-fractional-revision", () => {
    expect(noShowPingDeliveryKey(" m1 ", " a " as never, 1.9)).toBe(noShowPingDeliveryKey("m1", "a" as never, 1));
    expect(noShowPingDeliveryKey("m1", "a" as never, Number.NaN)).toBe(noShowPingDeliveryKey("m1", "a" as never, 0));
  });
});
