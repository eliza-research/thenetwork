import { describe, expect, test } from "vitest";
import { normalizeSliceQuery, parseAnalyticsFilter } from "../src/analytics.ts";

describe("analytics dimension filters read ALL as no filter", () => {
  test("query-string dimensions in any casing of all are dropped, like city", () => {
    const url = new URL("https://example.test/analytics?city=ALL&desireLane=ALL&channel=All&campaignId=aLl&entrySurface=ALL");
    const filter = parseAnalyticsFilter(url, "ntwrk" as never);
    expect(filter.city).toBeUndefined();
    expect(filter.desireLane).toBeUndefined();
    expect(filter.channel).toBeUndefined();
    expect(filter.campaignId).toBeUndefined();
    expect(filter.entrySurface).toBeUndefined();
  });

  test("a real dimension value keeps its casing", () => {
    const url = new URL("https://example.test/analytics?desireLane=Romance&channel=Referral");
    const filter = parseAnalyticsFilter(url, "ntwrk" as never);
    expect(filter.desireLane).toBe("Romance");
    expect(filter.channel).toBe("Referral");
  });

  test("slice-query dimensions read ALL the same way", () => {
    const result = normalizeSliceQuery({ filter: { desireLane: "ALL", channel: "ALL" } }, "ntwrk" as never);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.query.filter.desireLane).toBeUndefined();
      expect(result.query.filter.channel).toBeUndefined();
    }
  });
});
