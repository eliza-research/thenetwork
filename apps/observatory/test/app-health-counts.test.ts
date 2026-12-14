import { describe, expect, test } from "vitest";
import { appHealth } from "../src/health.ts";

const state = (alerts: unknown[]) => ({
  clock: { now: 1_000_000 },
  opportunities: [],
  members: [],
  env: { mode: "sim" },
  stats: { alerts },
}) as never;

describe("appHealth counts", () => {
  test("unreadable alert counts do not poison the failure totals", () => {
    const h = appHealth("ntwrk" as never, state([
      { key: "send_refused:x", count: Number.NaN, level: "warn" },
      { key: "guard_blocked", count: -3, level: "bad" },
      { key: "service_channel:y", count: 2, level: "info" },
      { key: "review_sla_missed", count: Number.POSITIVE_INFINITY, level: "warn" },
    ]), 12);
    expect(h.sendFailures).toBe(2);
    expect(h.slaMisses).toBe(0);
    expect(h.worst).toBe("bad");
  });

  test("readable counts keep their totals", () => {
    const h = appHealth("ntwrk" as never, state([
      { key: "send_refused:x", count: 3, level: "warn" },
      { key: "review_sla_missed", count: 4, level: "info" },
    ]), 12);
    expect(h.sendFailures).toBe(3);
    expect(h.slaMisses).toBe(4);
    expect(h.slaHours).toBe(12);
  });
});
