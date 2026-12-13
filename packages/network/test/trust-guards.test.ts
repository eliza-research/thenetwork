import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";
describe("trust guards", () => {
  test("self-report, NaN points and imported level mismatch", () => {
    const trust = new Trust();
    expect(trust.report("m1" as never, "m1" as never, 0, { met: true })).toBe(0);
    trust.add("m1" as never, 0, "report_received", Number.NaN);
    expect(trust.get("m1" as never).score).toBe(0);
    trust.importState([{ id: "m2" as never, score: 100, level: "ok", events: [], reportsFrom: [], blocksMade: [] }]);
    expect(trust.level("m2" as never)).toBe("hold");
  });
});
