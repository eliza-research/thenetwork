import { describe, expect, test } from "vitest";
import { detectAnomalies } from "../src/analytics/engine.ts";

const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const spiky = [10, 11, 10, 9, 10, 11, 10, 48].map((value, idx) => ({
  ts: start + idx * DAY,
  label: `d${idx}`,
  value,
}));
const flat = [10, 11, 10, 9, 10, 11, 10, 10].map((value, idx) => ({
  ts: start + idx * DAY,
  label: `d${idx}`,
  value,
}));

describe("detectAnomalies option guards", () => {
  test("a non-finite alpha, threshold or window falls back to the defaults instead of disabling detection", () => {
    expect(detectAnomalies(spiky, { metric: "stop_rate" }).length).toBeGreaterThanOrEqual(1);
    expect(detectAnomalies(spiky, { metric: "stop_rate", alpha: Number.NaN }).length).toBeGreaterThanOrEqual(1);
    expect(detectAnomalies(spiky, { metric: "stop_rate", zThreshold: Number.NaN }).length).toBeGreaterThanOrEqual(1);
    expect(detectAnomalies(spiky, { metric: "stop_rate", minWindow: Number.NaN }).length).toBeGreaterThanOrEqual(1);
  });

  test("a non-positive threshold does not alert on a flat series", () => {
    expect(detectAnomalies(flat, { metric: "stop_rate", zThreshold: -1 })).toEqual([]);
    expect(detectAnomalies(flat, { metric: "stop_rate", zThreshold: 0 })).toEqual([]);
  });
});
