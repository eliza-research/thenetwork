import { describe, expect, it } from "vitest";
import {
  evalHead,
  fitClefWeights,
  fitHead,
  kendallTau,
  krippendorffAlphaBinary,
  parseLabel,
  rawHead,
  type FeatureRows,
  type LabelledPair,
} from "../src/packs/love/clef-fit/fit.ts";

describe("clef-fit hardening", () => {
  it("rejects empty flags, arrays, whitespace photo IDs, and inherited fields in parseLabel", () => {
    expect(parseLabel({ flag: "" })).toBeNull();
    expect(parseLabel({ flag: "   " })).toBeNull();
    expect(parseLabel(["a", "b"])).toBeNull();
    expect(parseLabel({ a: "  ", b: "p2", winner: "a" })).toBeNull();
    const inherited = Object.create({ a: "p1", b: "p2", winner: "a" });
    expect(parseLabel(inherited)).toBeNull();
    expect(parseLabel({ flag: " p1 ", reason: " minor ", rater: " r1 " })).toEqual({ flag: "p1", reason: "minor", rater: "r1" });
    expect(parseLabel({ a: "p1", b: " p1 ", winner: "a" })).toBeNull();
    expect(parseLabel({ a: " p1 ", b: " p2 ", winner: " p1 ", rater: " r1 " })).toEqual({
      a: "p1",
      b: "p2",
      winner: "a",
      rater: "r1",
    });
  });

  it("handles non-finite features/weights without crashing evalHead or poisoning Newton fit", () => {
    const rows: FeatureRows = new Map([
      ["p1", { "face.symmetry": 1.0, "face.skin": Number.NaN }],
      ["p2", { "face.symmetry": -1.0, "face.skin": 0.5 }],
    ]);
    const pairs: LabelledPair[] = [{ a: "p1", b: "p2", winner: "a" }];
    const ev = evalHead({ w: { "face.symmetry": 1, "face.skin": Number.NaN }, b: 0 }, rows, pairs);
    expect(ev.n).toBe(1);
    expect(ev.accuracy).toBe(1);
    expect(Number.isFinite(ev.logLoss)).toBe(true);
    expect(Number.isFinite(rawHead({ w: { "face.symmetry": 1, "face.skin": 2 }, b: 0 }, rows.get("p1")!))).toBe(true);

    const { head } = fitHead(rows, pairs, { l2: 0.1, features: ["face.symmetry", "face.skin"] });
    for (const v of Object.values(head.w)) expect(Number.isFinite(v)).toBe(true);
  });

  it("rejects negative/NaN l2 in fitHead and invalid holdout/minPairs in fitClefWeights", () => {
    const rows: FeatureRows = new Map([["p1", { f: 1 }], ["p2", { f: 0 }]]);
    expect(() => fitHead(rows, [], { l2: -0.1 })).toThrow(RangeError);
    expect(() => fitHead(rows, [], { l2: Number.NaN })).toThrow(RangeError);
    expect(() => fitClefWeights(rows, [], { version: "v1", fittedAt: "2026-12-01", holdout: 1 })).toThrow(RangeError);
    expect(() => fitClefWeights(rows, [], { version: "v1", fittedAt: "2026-12-01", holdout: Number.NaN })).toThrow(RangeError);
    expect(() => fitClefWeights(rows, [], { version: "v1", fittedAt: "2026-12-01", minPairs: -1 })).toThrow(RangeError);
  });

  it("ignores non-binary values in krippendorffAlphaBinary and non-finite scores in kendallTau", () => {
    // Without filtering, invalid values 2 and NaN were counted as 0, skewing alpha below 1
    expect(krippendorffAlphaBinary([[1, 1, 2, Number.NaN], [0, 0]])).toBe(1);
    expect(krippendorffAlphaBinary([[2, Number.NaN]])).toBeNull();

    const a = new Map([["x", 1], ["y", 2], ["z", Number.NaN]]);
    const b = new Map([["x", 10], ["y", 20], ["z", 30]]);
    expect(kendallTau(a, b)).toBe(1);
  });
});
