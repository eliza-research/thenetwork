import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-decay-nan-clock", () => {
  test("net-trust-decay-nan-clock", () => {
    const trust = new Trust(); trust.add("a", 0, "report_received", 3);
    trust.decay(NaN); expect(trust.get("a").lastDecay).toBe(0); expect(trust.get("a").score).toBe(3);
    trust.decay(14 * 86400000); expect(trust.get("a").score).toBe(2);
  });
});
