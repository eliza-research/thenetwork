import { describe, expect, it } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

describe("groupBy trimming and deduplication", () => {
  it("trims whitespace from groupBy dimensions", () => {
    const result = normalizeSliceQuery({
      metric: "verified_signups",
      groupBy: [" city ", "  channel"],
    }, "Ntwrk");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.query.groupBy).toEqual(["city", "channel"]);
    }
  });
  it("deduplicates groupBy dimensions", () => {
    const result = normalizeSliceQuery({
      metric: "verified_signups",
      groupBy: ["city", "city", "channel"],
    }, "Ntwrk");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.query.groupBy).toEqual(["city", "channel"]);
    }
  });
  it("caps groupBy at 2 dimensions", () => {
    const result = normalizeSliceQuery({
      metric: "verified_signups",
      groupBy: ["city", "channel", "appId"],
    }, "Ntwrk");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.query.groupBy.length).toBeLessThanOrEqual(2);
    }
  });
});
