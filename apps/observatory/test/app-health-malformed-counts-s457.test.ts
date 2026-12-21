import { describe, expect, it } from "vitest";
import { appHealth } from "../src/health.ts";
import type { ObsState } from "../src/types.ts";

const state = (alerts: { level: "bad"; key: string; text: string; count: number }[]) => ({
  env: {}, clock: { now: 0 }, members: [], opportunities: [], stats: { alerts },
}) as unknown as ObsState;

describe("appHealth with malformed alert counts", () => {
  it("a NaN or negative alert count does not poison the totals", () => {
    const h = appHealth("ntwrk" as never, state([
      { level: "bad", key: "review_sla_missed", text: "x", count: Number.NaN },
      { level: "bad", key: "send_refused:budget", text: "x", count: -2 },
      { level: "bad", key: "guard_blocked", text: "x", count: 3 },
    ]), 24);
    expect(h.slaMisses).toBe(0);
    expect(h.sendFailures).toBe(3);
  });
  it("real counts still add up", () => {
    const h = appHealth("ntwrk" as never, state([
      { level: "bad", key: "review_sla_missed", text: "x", count: 2 },
      { level: "bad", key: "send_refused:budget", text: "x", count: 4 },
    ]), 24);
    expect(h.slaMisses).toBe(2);
    expect(h.sendFailures).toBe(4);
  });
});
