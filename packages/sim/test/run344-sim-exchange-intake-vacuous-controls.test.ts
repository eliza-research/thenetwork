import { describe, expect, test } from "vitest";
import { exchangeMetrics } from "../src/apps/exchange/metrics.ts";

describe("sim-exchange-intake-vacuous-controls", () => {
  test("sim-exchange-intake-vacuous-controls", () => {
    { const run = { seed: 1, personas: [], items: [], matchedPairs: [], packCompatibleRate: 0, randomCompatibleRate: 0, intakeRefusals: { fhaRefused: 0, fhaTotal: 0, scamRefused: 0, scamTotal: 0, childcareRefused: 0, childcareTotal: 0, minorRefused: 0, minorTotal: 0 }, availabilityIntake: { repliesListed: 0, giveawaysTotal: 0, giveawaysListed: 0 } } as never; expect(exchangeMetrics(run).intakePositiveControlsOk).toBe(false); }
    { const run = { seed: 1, personas: [], items: [], matchedPairs: [], packCompatibleRate: 0, randomCompatibleRate: 0, intakeRefusals: { fhaRefused: 1, fhaTotal: 1, scamRefused: 1, scamTotal: 1, childcareRefused: 1, childcareTotal: 1, minorRefused: 1, minorTotal: 1 }, availabilityIntake: { repliesListed: 0, giveawaysTotal: 0, giveawaysListed: 0 } } as never; expect(exchangeMetrics(run).intakePositiveControlsOk).toBe(true); }
  });
});
