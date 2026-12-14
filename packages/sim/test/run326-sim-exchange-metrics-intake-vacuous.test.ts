import { describe, expect, test } from "vitest";
import { exchangeMetrics } from "../src/apps/exchange/metrics.ts";

describe("sim-exchange-metrics-intake-vacuous", () => {
  test("sim-exchange-metrics-intake-vacuous", () => {
    const base = { seed: 1, personas: [], items: [], matchedPairs: [], packCompatibleRate: 0, randomCompatibleRate: 0, availabilityIntake: { repliesListed: 0, giveawaysTotal: 0, giveawaysListed: 0 } };
    const zero = { fhaRefused: 0, fhaTotal: 0, scamRefused: 0, scamTotal: 0, childcareRefused: 0, childcareTotal: 0, minorRefused: 0, minorTotal: 0 };
    expect(exchangeMetrics({ ...base, intakeRefusals: zero } as never).intakePositiveControlsOk).toBe(false);
    const one = { fhaRefused: 1, fhaTotal: 1, scamRefused: 1, scamTotal: 1, childcareRefused: 1, childcareTotal: 1, minorRefused: 1, minorTotal: 1 };
    expect(exchangeMetrics({ ...base, intakeRefusals: one } as never).intakePositiveControlsOk).toBe(true);
  });
});
