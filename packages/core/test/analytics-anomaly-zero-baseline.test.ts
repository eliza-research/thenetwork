import { describe, expect, test } from "vitest";
import { detectAnomalies } from "../src/analytics/engine.ts";

const DAY = 24 * 60 * 60_000;
const START = Date.UTC(2026, 11, 1);
const seriesOf = (values: number[]) => values.map((value, idx) => ({ ts: START + idx * DAY, label: `d${idx}`, value }));

describe("detectAnomalies on a zero baseline", () => {
  test("the first single count after quiet days is not a critical anomaly", () => {
    // Observatory time series are zero-filled counts (signups, meetings,
    // messages, stops): one stop after a quiet week is ordinary, not a
    // million-sigma critical alert.
    const alerts = detectAnomalies(seriesOf([0, 0, 0, 0, 0, 0, 0, 1]), { metric: "opt_out_stops" });
    expect(alerts).toEqual([]);
  });

  test("a real burst from a zero baseline still alerts", () => {
    const alerts = detectAnomalies(seriesOf([0, 0, 0, 0, 0, 0, 0, 10]), { metric: "opt_out_stops" });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.observed).toBe(10);
    expect(alerts[0]?.severity).toBe("critical");
  });
});
