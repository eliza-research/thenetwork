import { describe, expect, test } from "vitest";
import { exchangeMetrics } from "../src/apps/exchange/metrics.ts";
import type { ExchangeWorldRun } from "../src/apps/exchange/world.ts";

const runWith = (giveawaysTotal: number, giveawaysListed: number): ExchangeWorldRun => ({
  seed: 1,
  personas: [],
  items: [],
  matchedPairs: [],
  intakeRefusals: {
    fhaRefused: 0, fhaTotal: 0, scamRefused: 0, scamTotal: 0,
    childcareRefused: 0, childcareTotal: 0, minorRefused: 0, minorTotal: 0,
  },
  availabilityIntake: { repliesListed: 0, repliesTotal: 0, giveawaysListed, giveawaysTotal },
  packCompatibleRate: 0,
  randomCompatibleRate: 0,
} as unknown as ExchangeWorldRun);

describe("exchangeMetrics availability misses", () => {
  test("listing more giveaways than the total is zero misses, not a negative count", () => {
    expect(exchangeMetrics(runWith(2, 5)).newMissesVsDevelop).toBe(0);
  });

  test("an ordinary shortfall still counts", () => {
    expect(exchangeMetrics(runWith(5, 2)).newMissesVsDevelop).toBe(3);
  });
});
