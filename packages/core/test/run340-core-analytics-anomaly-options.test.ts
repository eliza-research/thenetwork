import { describe, expect, test } from "vitest";
import { detectAnomalies } from "../src/analytics/engine.ts";

describe("core-analytics-anomaly-options", () => {
  test("core-analytics-anomaly-options", () => {
    const series = [...Array(10)].map((_, i) => ({ ts: i, label: String(i), value: 10 })).concat([{ ts: 10, label: "10", value: 100 }]); expect(detectAnomalies(series, { metric: "x", alpha: Number.NaN, minWindow: Number.NaN }).length).toBeGreaterThan(0); expect(detectAnomalies(series.slice(0, 10), { metric: "x", zThreshold: -1 })).toHaveLength(0);
    expect(detectAnomalies(series, { metric: "x" }).length).toBeGreaterThan(0);
  });
});
