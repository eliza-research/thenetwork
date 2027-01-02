import { describe, expect, test } from "vitest";
import { exchangeMetrics } from "../src/apps/exchange/metrics.ts";

const run = (intakeRefusals: object) => ({ seed: 1, personas: [], items: [], matchedPairs: [],
  packCompatibleRate: 0, randomCompatibleRate: 0, intakeRefusals,
  availabilityIntake: { repliesListed: 0, giveawaysTotal: 0, giveawaysListed: 0 } }) as never;

describe("exchangeMetrics intakePositiveControlsOk", () => {
  test("zero controls is not ok; refused controls still pass", () => {
    expect(exchangeMetrics(run({ fhaRefused: 0, fhaTotal: 0, scamRefused: 0, scamTotal: 0, childcareRefused: 0, childcareTotal: 0, minorRefused: 0, minorTotal: 0 })).intakePositiveControlsOk).toBe(false);
    expect(exchangeMetrics(run({ fhaRefused: 1, fhaTotal: 1, scamRefused: 2, scamTotal: 2, childcareRefused: 1, childcareTotal: 1, minorRefused: 1, minorTotal: 1 })).intakePositiveControlsOk).toBe(true);
  });
});
