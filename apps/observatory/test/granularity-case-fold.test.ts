import { describe, expect, test } from "vitest";
import { normalizeSliceGranularity, normalizeTimeSeriesGranularity } from "../src/analytics.ts";

describe("analytics granularity", () => {
  test("a capitalised or padded granularity names the same bucket", () => {
    expect(normalizeTimeSeriesGranularity("HOUR")).toBe("hour");
    expect(normalizeTimeSeriesGranularity(" 1W ")).toBe("week");
    expect(normalizeSliceGranularity("Total")).toBe("total");
    expect(normalizeSliceGranularity("week")).toBe("week");
    expect(normalizeTimeSeriesGranularity("fortnight")).toBe("day");
  });
});
