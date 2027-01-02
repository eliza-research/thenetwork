import { describe, expect, test } from "vitest";
import {
  clefRelayClassifier,
  DEFAULT_RELAY_CLEF_WEIGHTS,
  directRelayClefWeights,
  RELAY_CLEF_QUESTIONS,
  relayClefDecide,
  relayClefLogit,
  relayClefProb,
  relayClefQuestionsFor,
  validateRelayClefWeights,
  type RelayClefWeights,
} from "../src/relayClef.ts";
import { ClefError, type ClefResult } from "../src/packs/love/clef.ts";

describe("relayClef validation and fail-closed decision hardening", () => {
  test("validateRelayClefWeights rejects non-finite or out-of-range uncertain bounds, blank version, and non-record head weights", () => {
    const clone = (): RelayClefWeights => structuredClone(DEFAULT_RELAY_CLEF_WEIGHTS);

    const nanMinConf = clone();
    nanMinConf.uncertain.minConfidence = Number.NaN;
    expect(() => validateRelayClefWeights(nanMinConf)).toThrow(ClefError);

    const outOfRangeFloor = clone();
    outOfRangeFloor.uncertain.floor = 1.5;
    expect(() => validateRelayClefWeights(outOfRangeFloor)).toThrow(ClefError);

    const negativeMinConf = clone();
    negativeMinConf.uncertain.minConfidence = -0.1;
    expect(() => validateRelayClefWeights(negativeMinConf)).toThrow(ClefError);

    const blankVersion = clone();
    blankVersion.version = "   ";
    expect(() => validateRelayClefWeights(blankVersion)).toThrow(ClefError);

    const nullWeights = clone();
    (nullWeights.heads.scam as { w: unknown }).w = null;
    expect(() => validateRelayClefWeights(nullWeights)).toThrow(ClefError);

    const arrayWeights = clone();
    (arrayWeights.heads.scam as { w: unknown }).w = [];
    expect(() => validateRelayClefWeights(arrayWeights)).toThrow(ClefError);
  });

  test("relayClefLogit, relayClefProb, and relayClefDecide ignore non-finite features and fail closed on non-finite confidence", () => {
    const xWithNaN = { money: Number.NaN, ordinary: 1 };
    const logit = relayClefLogit(DEFAULT_RELAY_CLEF_WEIGHTS.heads.scam, xWithNaN);
    expect(Number.isFinite(logit)).toBe(true);
    const prob = relayClefProb(DEFAULT_RELAY_CLEF_WEIGHTS.heads.scam, xWithNaN);
    expect(Number.isFinite(prob)).toBe(true);
    expect(prob).toBeLessThan(0.5);

    const directW = directRelayClefWeights();
    expect(relayClefProb(directW.heads.scam, { direct_scam: Number.NaN })).toBe(0);

    // Non-finite feature must not cause p < h.hold to evaluate false and falsely hold
    const dNaNFeature = relayClefDecide(DEFAULT_RELAY_CLEF_WEIGHTS, xWithNaN, 0.9);
    expect(dNaNFeature.hold).toEqual([]);
    expect(dNaNFeature.block).toEqual([]);

    // Non-finite confidence must fail closed to uncertain=true when a high-risk head reaches uncertain.floor
    const borderlineScam = { money: 0.9 }; // logit = -5 + 4.5 = -0.5 -> p ~= 0.3775 (>= 0.3 floor, < 0.5 hold)
    const dLowConf = relayClefDecide(DEFAULT_RELAY_CLEF_WEIGHTS, borderlineScam, 0.2);
    expect(dLowConf.uncertain).toBe(true);

    const dNaNConf = relayClefDecide(DEFAULT_RELAY_CLEF_WEIGHTS, borderlineScam, Number.NaN);
    expect(dNaNConf.uncertain).toBe(true);
  });

  test("relayClefQuestionsFor returns a fresh copy in both mode so callers cannot mutate RELAY_CLEF_QUESTIONS", () => {
    const q = relayClefQuestionsFor(DEFAULT_RELAY_CLEF_WEIGHTS);
    expect(q).not.toBe(RELAY_CLEF_QUESTIONS);
    delete q.money;
    expect(RELAY_CLEF_QUESTIONS.money).toBeDefined();
  });

  test("clefRelayClassifier falls back cleanly on malformed cached answers instead of throwing", async () => {
    const events: string[] = [];
    const classify = clefRelayClassifier({
      offline: true,
      answers: () => ({ answers: null as unknown as ClefResult["answers"] } as ClefResult),
      onEvent: (e) => events.push(e.outcome),
    });

    const out = await classify({ text: "hello there", kind: "text" });
    expect(out).toEqual({ flags: [], unavailable: true });
    expect(events).toEqual(["error"]);
  });

  test("featureValue clamps +Infinity to 1 so direct heads and severe/offplatform gates fail closed", () => {
    const directW = directRelayClefWeights();
    const res = relayClefDecide(directW, { direct_harassment: Number.POSITIVE_INFINITY, threat: Number.POSITIVE_INFINITY });
    expect(res.scores.harassment).toBe(1);
    expect(res.block).toContain("harassment");

    const bankW = { ...DEFAULT_RELAY_CLEF_WEIGHTS, contactOffplatformHold: 0.7 };
    const offRes = relayClefDecide(bankW, { offplatform: Number.POSITIVE_INFINITY });
    expect(offRes.hold).toContain("contact_fishing");
  });

  test("clefRelayClassifier does not cache malformed live responses so subsequent calls can succeed", async () => {
    const cache = new Map<string, ClefResult>();
    let calls = 0;
    const validAnswers = Object.fromEntries(
      Object.keys(RELAY_CLEF_QUESTIONS).map((k) => [k, { noul: 0.05, confidence: 0.9 }]),
    );
    const classify = clefRelayClassifier({
      token: "test-token",
      accountId: "test-account",
      answers: (key) => cache.get(key),
      record: (key, result) => { cache.set(key, result); },
      fetch: async () => {
        calls += 1;
        const answers = calls === 1 ? true : validAnswers;
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, result: { answers } }),
        };
      },
    });

    const first = await classify({ text: "coffee next week?", kind: "text" });
    expect(first).toEqual({ flags: [], unavailable: true });
    expect(cache.size).toBe(0);

    const second = await classify({ text: "coffee next week?", kind: "text" });
    expect(second.unavailable).toBeUndefined();
    expect(second.flags).toEqual([]);
    expect(cache.size).toBe(1);
    expect(calls).toBe(2);
  });
});
