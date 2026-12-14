import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("network-trust-self-report", () => {
  test("network-trust-self-report", () => {
    const t = new Trust();
    t.add("a" as never, 0, "report_received" as never, 3);
    expect(t.report("a" as never, "a" as never, 1000, { met: true })).toBe(0);
    expect(t.get("a" as never).score).toBe(3);
    const t2 = new Trust();
    t2.add("a" as never, 0, "report_received" as never, 3);
    expect(t2.report("a" as never, "b" as never, 1000, { met: true })).toBe(3);
  });
});
