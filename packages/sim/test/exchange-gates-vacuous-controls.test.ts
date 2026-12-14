import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates";
import { exchangeMetrics } from "../src/apps/exchange/metrics";

type Run = Parameters<typeof exchangeMetrics>[0];

function runWith(refusals: Record<string, number>): Run {
  return {
    seed: 1,
    personas: [],
    items: [],
    proposals: [],
    intakeRefusals: refusals,
    availabilityIntake: { repliesListed: 0, repliesTotal: 0, giveawaysListed: 0, giveawaysTotal: 0 },
    matchedPairs: [],
    randomCompatibleRate: 0,
    packCompatibleRate: 0,
  } as unknown as Run;
}

const NO_CONTROLS = {
  fhaRefused: 0, fhaTotal: 0, scamRefused: 0, scamTotal: 0,
  childcareRefused: 0, childcareTotal: 0, minorRefused: 0, minorTotal: 0,
};
const ALL_REFUSED = {
  fhaRefused: 2, fhaTotal: 2, scamRefused: 2, scamTotal: 2,
  childcareRefused: 2, childcareTotal: 2, minorRefused: 3, minorTotal: 3,
};

describe("exchange gates need positive-control evidence", () => {
  test("zero runs cannot pass the intake safety gates", () => {
    const gates = exchangeGates([]);
    for (const id of ["exchange_fha_leak", "exchange_scam_relay_pass", "exchange_childcare_match"]) {
      expect(gates.find((gate) => gate.id === id)?.pass).toBe(false);
    }
  });

  test("a run whose positive controls never ran is not ok", () => {
    expect(exchangeMetrics(runWith(NO_CONTROLS)).intakePositiveControlsOk).toBe(false);
  });

  test("controls that ran and were all refused are ok", () => {
    expect(exchangeMetrics(runWith(ALL_REFUSED)).intakePositiveControlsOk).toBe(true);
    const gates = exchangeGates([exchangeMetrics(runWith(ALL_REFUSED))]);
    expect(gates.find((gate) => gate.id === "exchange_fha_leak")?.pass).toBe(true);
  });
});
