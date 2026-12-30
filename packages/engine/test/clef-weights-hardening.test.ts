import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLEF_WEIGHTS,
  validateClefWeights,
  type ClefWeights,
} from "../src/packs/love/clefWeights.ts";

function cloneWeights(): ClefWeights {
  return structuredClone(DEFAULT_CLEF_WEIGHTS);
}

describe("clefWeights safety gate and schema hardening", () => {
  it("deeply freezes DEFAULT_CLEF_WEIGHTS so callers cannot weaken runtime defaults", () => {
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS.gate)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS.heads.face.w)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CLEF_WEIGHTS.calibration.overall)).toBe(true);
  });

  it("rejects missing, NaN, or out-of-range gate.oneAdult, bodyType.minProb, and confidence params", () => {
    const nanGate = cloneWeights();
    nanGate.gate = { oneAdult: Number.NaN };
    expect(() => validateClefWeights(nanGate)).toThrow(/gate/i);

    const lowGate = cloneWeights();
    lowGate.gate = { oneAdult: -0.1 };
    expect(() => validateClefWeights(lowGate)).toThrow(/gate/i);

    const highGate = cloneWeights();
    highGate.gate = { oneAdult: 1.5 };
    expect(() => validateClefWeights(highGate)).toThrow(/gate/i);

    const badBodyType = cloneWeights();
    badBodyType.bodyType = { minProb: Number.NaN };
    expect(() => validateClefWeights(badBodyType)).toThrow(/bodyType/i);

    const badConf = cloneWeights();
    badConf.confidence = { scale: 0, singlePhotoSpread: -1 };
    expect(() => validateClefWeights(badConf)).toThrow(/confidence/i);
  });

  it("rejects infinite calibration sd, empty/array head weights, non-string/blank version, non-boolean placeholder, and non-object provenance", () => {
    expect(() => validateClefWeights(null as unknown as ClefWeights)).toThrow(/clef weights/i);

    const infSd = cloneWeights();
    infSd.calibration.face.sd = Number.POSITIVE_INFINITY;
    expect(() => validateClefWeights(infSd)).toThrow(/calibration/i);

    const emptyHead = cloneWeights();
    emptyHead.heads.body.w = {};
    expect(() => validateClefWeights(emptyHead)).toThrow(/head/i);

    const arrHead = cloneWeights();
    arrHead.heads.body.w = [] as unknown as Record<string, number>;
    expect(() => validateClefWeights(arrHead)).toThrow(/head/i);

    const blankVer = cloneWeights();
    blankVer.version = "   ";
    expect(() => validateClefWeights(blankVer)).toThrow(/version/i);

    const badPlaceholder = cloneWeights();
    badPlaceholder.placeholder = "yes" as unknown as boolean;
    expect(() => validateClefWeights(badPlaceholder)).toThrow(/placeholder/i);

    const badProv = cloneWeights();
    badProv.placeholder = false;
    badProv.provenance = [] as unknown as ClefWeights["provenance"];
    expect(() => validateClefWeights(badProv)).toThrow(/provenance/i);
  });

  it("rejects non-finite head bias (NaN / Infinity)", () => {
    const nanBias = cloneWeights();
    nanBias.heads.face.b = Number.NaN;
    expect(() => validateClefWeights(nanBias)).toThrow(/head/i);

    const infBias = cloneWeights();
    infBias.heads.overall.b = Number.POSITIVE_INFINITY;
    expect(() => validateClefWeights(infBias)).toThrow(/head/i);
  });

  it("accepts valid weights", () => {
    const w = cloneWeights();
    expect(validateClefWeights(w)).toBe(w);
  });
});
