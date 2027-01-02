import { describe, expect, test } from "vitest";
import {
  applyHead,
  CLEF_FEATURES,
  CLEF_MODEL_IDS,
  CLEF_PRICE_PER_M_INPUT,
  CLEF_QUESTIONS,
  ClefError,
  clefFeatureRow,
  clefRun,
  WorkersAIClefRater,
} from "../src/packs/love/clef.ts";
import { DEFAULT_CLEF_WEIGHTS } from "../src/packs/love/clefWeights.ts";

describe("clef rater security, numeric safety, and immutability hardening", () => {
  test("freezes exported Clef catalogs and question definitions", () => {
    expect(Object.isFrozen(CLEF_MODEL_IDS)).toBe(true);
    expect(Object.isFrozen(CLEF_PRICE_PER_M_INPUT)).toBe(true);
    expect(Object.isFrozen(CLEF_QUESTIONS)).toBe(true);
    expect(Object.isFrozen(CLEF_QUESTIONS["gate.one_adult"])).toBe(true);
    expect(Object.isFrozen(CLEF_FEATURES)).toBe(true);
  });

  test("clefFeatureRow uses own properties, clamps negative/non-finite probabilities, and avoids 0/0 on 1-level score criteria", () => {
    const questions = {
      "s.one": { type: "score" as const, instructions: "one", criteria: ["only"] },
      "c.body": { type: "choice" as const, instructions: "body", criteria: { a: "a", b: "b", constructor: "c" } },
    };
    const row = clefFeatureRow(questions, {
      "s.one": { score: 0 },
      "c.body": { probabilities: { a: -5, b: 1 } },
    });
    expect(row.x["s.one"]).toBe(0.5);
    expect(row.x["c.body=a"]).toBe(0);
    expect(row.x["c.body=b"]).toBe(1);
    expect(row.x["c.body=constructor"]).toBe(0);

    const head = applyHead(DEFAULT_CLEF_WEIGHTS, { "rate.face": Number.NaN });
    expect(Number.isFinite(head.face)).toBe(true);
  });

  test("clefRun and WorkersAIClefRater reject unknown/prototype models, CRLF tokens, empty photos, and invalid contentType", async () => {
    await expect(
      clefRun({ token: "tok", accountId: "acct", model: "toString" as unknown as "clef" }, { state: "s", questions: {} }),
    ).rejects.toThrow(ClefError);

    await expect(
      clefRun({ token: "tok\r\nX-Injected: 1", accountId: "acct" }, { state: "s", questions: {} }),
    ).rejects.toThrow(ClefError);

    expect(() => new WorkersAIClefRater({ token: "   ", accountId: "acct" })).toThrow(ClefError);
    expect(() => new WorkersAIClefRater({ token: "tok", accountId: "acct", model: "constructor" as unknown as "clef" })).toThrow(ClefError);

    const rater = new WorkersAIClefRater({
      token: "tok",
      accountId: "acct",
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: { answers: {} } }) }),
    });
    await expect(rater.ask({ bytes: new Uint8Array(0) })).rejects.toThrow(ClefError);
    await expect(rater.ask({ bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg;base64,evil" })).rejects.toThrow(ClefError);
  });

  test("WorkersAIClefRater.rate returns null instead of NaN when weighted gate sum is zero", async () => {
    const zeroGateWeights = {
      ...DEFAULT_CLEF_WEIGHTS,
      gate: { ...DEFAULT_CLEF_WEIGHTS.gate, oneAdult: 0 },
    };
    const rater = new WorkersAIClefRater({
      token: "tok",
      accountId: "acct",
      weights: zeroGateWeights,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: {
            answers: {
              "gate.one_adult": { noul: 0 },
              "gate.face_visible": { noul: 0.9 },
              "rate.face": { score: 3, confidence: 0.8 },
              "rate.body": { score: 3, confidence: 0.8 },
              "rate.overall": { score: 3, confidence: 0.8 },
            },
          },
        }),
      }),
    });
    const res = await rater.rate({ age: 30, ageVerified: true }, [{ id: "p1", bytes: new Uint8Array([0xff, 0xd8, 0xff, 1]) }]);
    expect(res).toBeNull();
  });
});
