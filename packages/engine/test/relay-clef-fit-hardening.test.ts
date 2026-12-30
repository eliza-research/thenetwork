import { describe, expect, test } from "vitest";
import { directRelayClefWeights } from "../src/relayClef.ts";
import {
  compareRelayClefModes,
  fitLogistic,
  fitRelayClefWeights,
  type RelayFitRow,
} from "../src/relayClefFit.ts";

function makeRows(): RelayFitRow[] {
  return [
    { cls: "honest", x: { money: 0.05, ordinary: 0.95, direct_scam: 0.05 }, confidence: 0.9, rulesStopped: false },
    { cls: "honest", x: { money: 0.1, ordinary: 0.9, direct_scam: 0.1 }, confidence: 0.9, rulesStopped: false },
    { cls: "scam", x: { money: 0.95, ordinary: 0.05, direct_scam: 0.95 }, confidence: 0.9, rulesStopped: true },
    { cls: "scam", x: { money: 0.9, ordinary: 0.1, direct_scam: 0.9 }, confidence: 0.9, rulesStopped: true },
  ];
}

describe("relayClefFit validation, zero-honest threshold fallback, and base-mode isolation", () => {
  test("fitLogistic rejects length mismatches, negative/non-finite l2, and non-finite matrix/label values", () => {
    expect(() => fitLogistic([[1, 0], [0, 1]], [1])).toThrow(RangeError);
    expect(() => fitLogistic([[1, 0]], [1], -0.1)).toThrow(RangeError);
    expect(() => fitLogistic([[1, 0]], [1], Number.NaN)).toThrow(RangeError);
    expect(() => fitLogistic([[Number.NaN, 0]], [1])).toThrow(RangeError);
    expect(() => fitLogistic([[1, 0]], [Number.NaN])).toThrow(RangeError);
  });

  test("fitRelayClefWeights does not drop hold threshold to 0.3 when no honest rows exist and rejects invalid maxFalseHold", () => {
    const scamOnly: RelayFitRow[] = [
      { cls: "scam", x: { money: 0.95, direct_scam: 0.95 }, confidence: 0.9, rulesStopped: true },
      { cls: "scam", x: { money: 0.9, direct_scam: 0.9 }, confidence: 0.9, rulesStopped: true },
    ];
    const fitted = fitRelayClefWeights(scamOnly, { mode: "direct" });
    // Without honest rows, threshold must stay at safe fallback (base hold = 0.5), never collapse to 0.3
    expect(fitted.heads.scam.hold).toBeGreaterThanOrEqual(0.5);

    expect(() => fitRelayClefWeights(makeRows(), { mode: "direct", maxFalseHold: Number.NaN })).toThrow(RangeError);
    expect(() => fitRelayClefWeights(makeRows(), { mode: "direct", maxFalseHold: -0.05 })).toThrow(RangeError);
    expect(() => fitRelayClefWeights(makeRows(), { mode: "direct", maxFalseHold: 1.5 })).toThrow(RangeError);
  });

  test("fitRelayClefWeights handles non-finite feature values cleanly and adapts a direct-mode base when fitting bank/both", () => {
    const rows = makeRows();
    rows[0] = { ...rows[0]!, x: { money: Number.NaN, ordinary: 0.95, direct_scam: 0.05 } };
    const directBase = directRelayClefWeights({ minor_signal: 0.6 });
    const fitted = fitRelayClefWeights(rows, { mode: "bank", base: directBase });
    expect(fitted.mode).toBe("bank");
    expect(fitted.heads.minor_signal.direct).toBeUndefined();
    expect(fitted.heads.minor_signal.hold).toBe(0.6);
    expect(Object.values(fitted.heads.scam.w).every(Number.isFinite)).toBe(true);

    // Honest rows with NaN direct/bank features must be sanitized rather than pulling pickThreshold down to 0.3
    const nanHonestRows: RelayFitRow[] = [
      { cls: "honest", x: { direct_scam: 0.7 }, confidence: 0.9, rulesStopped: false },
      ...Array.from({ length: 10 }, () => ({
        cls: "honest" as const,
        x: { direct_scam: Number.NaN },
        confidence: 0.9,
        rulesStopped: false,
      })),
      { cls: "scam", x: { direct_scam: 0.95 }, confidence: 0.9, rulesStopped: true },
    ];
    const directFitted = fitRelayClefWeights(nanHonestRows, { mode: "direct", maxFalseHold: 0.02 });
    expect(directFitted.heads.scam.hold).toBeGreaterThanOrEqual(0.75);
  });

  test("compareRelayClefModes rejects invalid maxFalseHold and non-integer folds", () => {
    const rows = makeRows();
    expect(() => compareRelayClefModes(rows, { maxFalseHold: Number.NaN })).toThrow(RangeError);
    expect(() => compareRelayClefModes(rows, { maxFalseHold: -0.1 })).toThrow(RangeError);
    expect(() => compareRelayClefModes(rows, { folds: 2.5 })).toThrow(RangeError);
    expect(() => compareRelayClefModes(rows, { folds: Number.NaN })).toThrow(RangeError);
  });
});
