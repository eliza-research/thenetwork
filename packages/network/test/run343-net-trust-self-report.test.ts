import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-self-report", () => {
  test("net-trust-self-report", () => {
    const trust = new Trust();
    trust.add("a", 1000, "report_received", 1);
    expect(trust.report("a", "a", 2000, { met: true })).toBe(0);
    expect(trust.get("a").score).toBe(1);
    expect(trust.report("a", "b", 3000, { met: true })).toBe(3);
  });
});
