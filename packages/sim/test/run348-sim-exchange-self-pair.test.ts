import { describe, expect, test } from "vitest";
import { exchangeMetrics } from "../src/apps/exchange/metrics.ts";

describe("sim-exchange-self-pair", () => {
  test("sim-exchange-self-pair", () => {
    { const run = { seed: 1, personas: [], items: [], matchedPairs: [{ aId: "a", bId: "a", reviewChecked: true, fhaChecked: true }], packCompatibleRate: 0.5, randomCompatibleRate: 0.25, intakeRefusals: { fhaRefused: 1, fhaTotal: 1, scamRefused: 1, scamTotal: 1, childcareRefused: 1, childcareTotal: 1, minorRefused: 1, minorTotal: 1 }, availabilityIntake: { repliesListed: 0, giveawaysTotal: 0, giveawaysListed: 0 } } as never; const m = exchangeMetrics(run); expect(m.proposals).toBe(0); expect(m.reviewRequiredShare).toBe(0); }
    { const run = { seed: 1, personas: [], items: [], matchedPairs: [{ aId: "a", bId: "b", reviewChecked: true, fhaChecked: true }], packCompatibleRate: 0.5, randomCompatibleRate: 0.25, intakeRefusals: { fhaRefused: 1, fhaTotal: 1, scamRefused: 1, scamTotal: 1, childcareRefused: 1, childcareTotal: 1, minorRefused: 1, minorTotal: 1 }, availabilityIntake: { repliesListed: 0, giveawaysTotal: 0, giveawaysListed: 0 } } as never; const m = exchangeMetrics(run); expect(m.proposals).toBe(1); expect(m.reviewRequiredShare).toBe(1); }
  });
});
