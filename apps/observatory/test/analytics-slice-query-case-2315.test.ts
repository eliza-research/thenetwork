import { describe, expect, test } from "vitest";
import { normalizeSliceQuery, normalizeTimeSeriesGranularity } from "../src/analytics.ts";

describe("analytics slice query spelling", () => {
  test("a padded or mixed-case metric and granularity read as themselves", () => {
    const result = normalizeSliceQuery({ metric: " Proposals ", granularity: " Week " }, "ntwrk" as never);
    expect(result).toMatchObject({ ok: true, query: { metric: "proposals", granularity: "week" } });
    expect(normalizeTimeSeriesGranularity(" 1H ")).toBe("hour");
  });

  test("an unknown metric is still refused", () => {
    expect(normalizeSliceQuery({ metric: "bogus" }, "ntwrk" as never)).toMatchObject({ ok: false });
  });
});
