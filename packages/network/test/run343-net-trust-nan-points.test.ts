import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("net-trust-nan-points", () => {
  test("net-trust-nan-points", () => {
    const trust = new Trust();
    trust.add("a", 1000, "report_received", Number.NaN);
    expect(trust.get("a").score).toBe(0);
    expect(trust.get("a").events).toHaveLength(0);
    trust.add("a", 2000, "report_received", 3);
    expect(trust.level("a")).toBe("watch");
  });
});
