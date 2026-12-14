import { describe, expect, test } from "vitest";
import { detectAnomalies } from "../src/analytics/engine.ts";

describe("core-anomaly-nan-point", () => {
  test("core-anomaly-nan-point", () => {
    const series = Array.from({ length: 10 }, (_, i) => ({ ts: i, value: 10 }));
    series.push({ ts: 10, value: Number.NaN }, { ts: 11, value: 100 });
    expect(detectAnomalies(series, { metric: "joins" }).length).toBeGreaterThan(0);
    expect(detectAnomalies(series.slice(0, 10), { metric: "joins" })).toEqual([]);
  });
});
