import { describe, expect, test } from "vitest";
import { appHealth } from "../src/health.ts";

describe("app health SLA misses", () => {
  test("repeated review-SLA-missed alerts all count toward the app's SLA misses", () => {
    const health = appHealth("love" as never, {
      clock: { now: 0 },
      stats: { alerts: [
        { level: "bad", key: "review_sla_missed", count: 2, text: "" },
        { level: "bad", key: "review_sla_missed", count: 3, text: "" },
      ] },
      opportunities: [], members: [], env: {},
    } as never, 24);
    expect(health.slaMisses).toBe(5);
  });
});
