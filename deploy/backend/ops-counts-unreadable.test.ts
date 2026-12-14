import { describe, expect, test } from "vitest";
import { collectNetwork, type NetworkProbe } from "./ops.ts";

const probe = (events: { type: string; action: string | null; n: number }[], statuses: Record<string, number>): NetworkProbe => ({
  id: "ntwrk:nyc",
  app: "ntwrk",
  health: async () => ({
    lastTick: { stored: 1_000, savedAt: 1_000 },
    backlog: { review: 0, reviewOverdue: 0, deferred: 0, outboundWaiting: 0 },
  }),
  since: async () => ({
    statuses,
    events,
    reports: [],
    sms: { today: 0, yesterday: 0 },
  }),
});

describe("collectNetwork counts", () => {
  test("an unreadable event or status count does not poison the metrics", async () => {
    const result = await collectNetwork(
      probe(
        [
          { type: "review_expired", action: null, n: Number.NaN },
          { type: "review_expired", action: null, n: 3 },
          { type: "safety_action", action: "hold", n: -2 },
          { type: "safety_action", action: "ban", n: Number.POSITIVE_INFINITY },
        ],
        { sent: Number.NaN, delivered: 4, failed: -1 },
      ),
      2_000,
    );
    expect(result.error).toBeUndefined();
    expect(result.reviewExpired24h).toBe(3);
    expect(result.safety24h.holds).toBe(0);
    expect(result.safety24h.bans).toBe(0);
    expect(result.sends24h.attempted).toBe(4);
    expect(result.sends24h.failed).toBe(0);
  });

  test("readable counts are unchanged", async () => {
    const result = await collectNetwork(
      probe([{ type: "review_expired", action: null, n: 2 }], { delivered: 5, failed: 1, refused: 2 }),
      2_000,
    );
    expect(result.reviewExpired24h).toBe(2);
    expect(result.sends24h).toMatchObject({ attempted: 6, failed: 1, refused: 2 });
  });
});
