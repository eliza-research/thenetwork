import { describe, expect, it } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

describe("normalizeSliceQuery normalisation", () => {
  it("trims/lowercases the metric and dedupes groupBy before the two-dimension cap", () => {
    const result = normalizeSliceQuery(
      { metric: " Proposals ", groupBy: ["city", "city", " channel ", "campaignId"] },
      "slop" as Parameters<typeof normalizeSliceQuery>[1],
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.query.metric).toBe("proposals");
      expect(result.query.groupBy).toEqual(["city", "channel"]);
    }
  });
  it("still rejects an unknown metric", () => {
    const result = normalizeSliceQuery({ metric: "nope" }, "slop" as Parameters<typeof normalizeSliceQuery>[1]);
    expect(result.ok).toBe(false);
  });
});
