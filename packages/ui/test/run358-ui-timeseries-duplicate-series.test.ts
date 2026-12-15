import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-timeseries-duplicate-series", () => {
  test("ui-timeseries-duplicate-series", () => {
    { const source = readFileSync(new URL("../src/components/console/TimeSeriesChart.tsx", import.meta.url), "utf8"); expect(source).toContain("uniqueSeries"); }
    { expect(source).toContain("TimeSeriesChart"); }
  });
});
