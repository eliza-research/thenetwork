import { describe, expect, test } from "vitest";
import { buildAnalyticsParams } from "../web/store.ts";

const filters = { city: "all", appId: "all", fromDate: "", toDate: "", granularity: "day" as const };

describe("buildAnalyticsParams whitespace", () => {
  test("blank and padded identifiers read as absent or canonical, padded dates still parse", () => {
    expect(buildAnalyticsParams("  ", { ...filters, city: " all ", appId: " ntwrk ", fromDate: " 2026-01-01 ", toDate: " 2026-01-31 " })).toEqual({
      campaignId: undefined,
      city: undefined,
      appId: "ntwrk",
      fromMs: Date.UTC(2026, 0, 1),
      toMs: Date.UTC(2026, 0, 31, 23, 59, 59, 999),
    });
  });
  test("ordinary values are unchanged and an invalid date still drops", () => {
    expect(buildAnalyticsParams(" camp1 ", { ...filters, city: " nyc ", appId: "slop", fromDate: "2026-02-01", toDate: "bad" })).toEqual({
      campaignId: "camp1",
      city: "nyc",
      appId: "slop",
      fromMs: Date.UTC(2026, 1, 1),
      toMs: undefined,
    });
  });
});
