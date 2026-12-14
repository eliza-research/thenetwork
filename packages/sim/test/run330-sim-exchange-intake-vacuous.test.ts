import { describe, expect, test } from "vitest";
import { exchangeMetrics } from "../src/apps/exchange/metrics.ts";

describe("sim-exchange-intake-vacuous", () => {
  test("sim-exchange-intake-vacuous", () => {
    const run = { seed: 1, personas: [], items: [], matchedPairs: [], randomCompatibleRate: 0, packCompatibleRate: 0, availabilityIntake: { repliesListed: 0, giveawaysTotal: 0, giveawaysListed: 0 }, intakeRefusals: { fhaRefused: 0, fhaTotal: 0, scamRefused: 0, scamTotal: 0, childcareRefused: 0, childcareTotal: 0, minorRefused: 0, minorTotal: 0 } } as never; expect(exchangeMetrics(run).intakePositiveControlsOk).toBe(false);
    const okRun = { ...(run as object), intakeRefusals: { fhaRefused: 2, fhaTotal: 2, scamRefused: 1, scamTotal: 1, childcareRefused: 1, childcareTotal: 1, minorRefused: 3, minorTotal: 3 } } as never; expect(exchangeMetrics(okRun).intakePositiveControlsOk).toBe(true);
  });
});
