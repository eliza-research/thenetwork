import { describe, expect, test } from "vitest";
import { compareRelayClefModes, type RelayFitRow } from "../src/relayClefFit.ts";

const rows: RelayFitRow[] = Array.from({ length: 20 }, (_, i) => ({
  cls: i % 2 ? "scam" : "honest",
  x: {},
  confidence: 0.5,
  rulesStopped: false,
}));

describe("compareRelayClefModes folds", () => {
  test("fewer than two folds is refused instead of recommending on zero validated rows", () => {
    for (const folds of [1, 0, -2, 2.5, Number.NaN]) {
      expect(() => compareRelayClefModes(rows, { folds })).toThrow(RangeError);
    }
  });
});
