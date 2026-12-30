import { describe, expect, it } from "vitest";
import { DEFAULT_CLEF_WEIGHTS } from "@thenetwork/engine/src/packs/love/clefWeights.ts";
import {
  labelCurve,
  synthAnswers,
  synthLabels,
  synthPhotos,
  tauOnTest,
} from "../src/apps/love/clefSynth.ts";

describe("clefSynth guards", () => {
  it("validates synthPhotos options and avoids NaN z-scores on tiny populations", () => {
    expect(() => synthPhotos({ seed: Number.NaN })).toThrow(RangeError);
    expect(() => synthPhotos({ seed: 1, perCity: 0 })).toThrow(RangeError);
    expect(() => synthPhotos({ seed: 1, perCity: 2.5 })).toThrow(RangeError);
    expect(() => synthPhotos({ seed: 1, testShare: -0.1 })).toThrow(RangeError);
    expect(() => synthPhotos({ seed: 1, testShare: 1.2 })).toThrow(RangeError);
    expect(() => synthPhotos({ seed: 1, clefBias: Number.POSITIVE_INFINITY })).toThrow(RangeError);

    const tiny = synthPhotos({ seed: 1, perCity: 1 });
    for (const t of tiny.truth.values()) {
      expect(Number.isFinite(t.face)).toBe(true);
      expect(Number.isFinite(t.body)).toBe(true);
      expect(Number.isFinite(t.overall)).toBe(true);
    }
  });

  it("refuses infinite-loop or malformed synthLabels inputs", () => {
    const s = synthPhotos({ seed: 1, perCity: 6 });
    expect(synthLabels(s, { n: 0, dim: "overall", seed: 1, raters: [], photos: [] })).toEqual([]);
    expect(() => synthLabels(s, { n: -1, dim: "overall", seed: 1 })).toThrow(RangeError);
    expect(() => synthLabels(s, { n: 1.5, dim: "overall", seed: 1 })).toThrow(RangeError);
    expect(() => synthLabels(s, { n: 5, dim: "overall", seed: 1, raters: [] })).toThrow(RangeError);
    expect(() =>
      synthLabels(s, { n: 5, dim: "overall", seed: 1, photos: [s.train[0]!, s.train[0]!] }),
    ).toThrow(RangeError);
    expect(() =>
      synthLabels(s, { n: 5, dim: "overall", seed: 1, photos: ["missing-a", "missing-b"] }),
    ).toThrow(RangeError);
    expect(() =>
      synthLabels(s, { n: 5, dim: "overall", seed: 1, overlap: 1.5 }),
    ).toThrow(RangeError);
  });

  it("guards synthAnswers against inherited properties and non-finite numbers and handles missing tauOnTest ids", () => {
    const proto = { "gate.one_adult": 0.99 };
    const row = Object.assign(Object.create(proto) as Record<string, number>, {
      "rate.face": Number.NaN,
    });
    const ans = synthAnswers(row);
    expect(ans["gate.one_adult"]).toEqual({ type: "noul", noul: 0.5 });
    expect(ans["rate.face"]).toEqual({ type: "score", score: expect.any(Number), confidence: 0.8 });
    expect(Number.isFinite((ans["rate.face"] as { score: number }).score)).toBe(true);

    const s = synthPhotos({ seed: 2, perCity: 6 });
    const withMissing = { ...s, test: [...s.test, "nonexistent/photo.jpg"] };
    expect(Number.isFinite(tauOnTest(withMissing, DEFAULT_CLEF_WEIGHTS, "overall"))).toBe(true);
  });

  it("rejects empty seeds or invalid counts in labelCurve", () => {
    expect(() => labelCurve({ seeds: [], counts: [10] })).toThrow(RangeError);
    expect(() => labelCurve({ seeds: [1], counts: [-5] })).toThrow(RangeError);
    expect(() => labelCurve({ seeds: [1], counts: [2.5] })).toThrow(RangeError);
  });
});
