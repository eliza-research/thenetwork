import { describe, expect, test } from "vitest";
import { computeTimeSeries } from "../src/analytics.ts";

describe("computeTimeSeries stops series", () => {
  test("an opt-out with a non-finite or out-of-range time is skipped, not a crash", () => {
    const engine = { slice: () => ({ rows: [] }) } as never;
    const state = {
      members: [],
      clock: { now: Date.UTC(2026, 0, 2) },
      feed: [
        { kind: "opt_out", t: Number.NaN, members: [] },
        { kind: "opt_out", t: Number.POSITIVE_INFINITY, members: [] },
        { kind: "opt_out", t: 9e15, members: [] },
        { kind: "opt_out", t: Date.UTC(2026, 0, 1, 12), members: [] },
      ],
    } as never;
    const out = computeTimeSeries(engine, state, "day", { appId: "all" } as never);
    expect(out.labels).toEqual(["2026-01-01"]);
    expect(out.series.stops).toEqual([{ ts: Date.UTC(2026, 0, 1), label: "2026-01-01", value: 1 }]);
  });
});
