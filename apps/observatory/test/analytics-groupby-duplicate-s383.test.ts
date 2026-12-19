import { describe, expect, it } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

describe("normalizeSliceQuery groupBy", () => {
  it("a repeated dimension is kept once, so the second distinct grouping survives", () => {
    const r = normalizeSliceQuery({ metric: "verified_signups", groupBy: ["city", "city", "channel"] }, "ntwrk");
    expect(r.ok && r.query.groupBy).toEqual(["city", "channel"]);
  });
  it("distinct dimensions and invalid entries behave as before", () => {
    const r = normalizeSliceQuery({ metric: "verified_signups", groupBy: ["city", "bogus", "channel", "ageBand"] }, "ntwrk");
    expect(r.ok && r.query.groupBy).toEqual(["city", "channel"]);
  });
});
