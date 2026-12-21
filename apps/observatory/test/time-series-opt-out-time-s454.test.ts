import { describe, expect, test } from "vitest";
import { computeTimeSeries } from "../src/analytics.ts";

const engine = { slice: () => ({ rows: [] }) } as never;
const state = (t: number) => ({
  members: [], feed: [{ kind: "opt_out", t }], clock: { now: 0 },
}) as never;

describe("computeTimeSeries opt-out times", () => {
  test.each([Number.NaN, Number.POSITIVE_INFINITY, 1e20])(
    "a malformed opt-out time %j is skipped, not thrown on", (t) => {
      const res = computeTimeSeries(engine, state(t), "day", { appId: "ntwrk" } as never);
      expect(res.series.stops).toEqual([]);
    });

  test("a real opt-out still lands in its day bucket", () => {
    const t = Date.UTC(2026, 11, 21, 12);
    const res = computeTimeSeries(engine, state(t), "day", { appId: "ntwrk" } as never);
    expect(res.series.stops).toEqual([{ ts: Date.UTC(2026, 11, 21), label: "2026-12-21", value: 1 }]);
  });
});
