import { describe, expect, test } from "vitest";
import { detectAnomalies } from "../src/analytics/engine.ts";

const point = (ts: number, value: number) => ({ ts, label: String(ts), value });

describe("detectAnomalies with non-finite points", () => {
  test("a NaN point does not blind the detector to a later spike", () => {
    const series = [
      ...Array.from({ length: 8 }, (_, i) => point(i, 10)),
      point(8, NaN),
      point(9, 100),
    ];
    const alerts = detectAnomalies(series, { metric: "verified_signups" });
    expect(alerts.map(a => a.at)).toContain(9);
  });

  test("an infinite point is not itself an alert and does not poison later points", () => {
    const series = [
      ...Array.from({ length: 8 }, (_, i) => point(i, 10)),
      point(8, Infinity),
      point(9, 10),
    ];
    expect(detectAnomalies(series, { metric: "verified_signups" })).toEqual([]);
  });
});
