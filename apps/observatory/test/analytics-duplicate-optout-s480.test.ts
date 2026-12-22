import { expect, test } from "vitest";
import { AnalyticsEngine, SimClock } from "@thenetwork/core";
import { computeTimeSeries } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same opt-out feed item listed twice is one stop in the time series", () => {
  const at = Date.UTC(2026, 11, 1, 12);
  const engine = new AnalyticsEngine({ clock: new SimClock(at) });
  const item = { seq: 7, t: at, kind: "opt_out", text: "a member opted out", members: ["m1"] };
  const state = {
    clock: { now: at },
    members: [{ id: "m1", city: "nyc", minor: false }],
    feed: [item, { ...item }, { seq: 8, t: at, kind: "opt_out", text: "another opted out", members: ["m2"] }],
  } as unknown as ObsState;
  const stops = computeTimeSeries(engine, state, "day", {}).series.stops.reduce((sum, point) => sum + point.value, 0);
  expect(stops).toBe(2);
});
