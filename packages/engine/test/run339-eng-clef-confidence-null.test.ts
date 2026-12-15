import { describe, expect, test } from "vitest";
import { clefFeatureRow } from "../src/packs/dating/clef.ts";

describe("eng-clef-confidence-null", () => {
  test("eng-clef-confidence-null", () => {
    const q = { "rate.face": { type: "noul", instructions: "x" } } as never;
    expect(clefFeatureRow(q, { "rate.face": { noul: 1, confidence: null } } as never).confidence).toBe(0.7);
    expect(clefFeatureRow(q, { "rate.face": { noul: 1, confidence: "" } } as never).confidence).toBe(0.7);
    expect(clefFeatureRow(q, { "rate.face": { noul: 1, confidence: 0.2 } }).confidence).toBe(0.2);
  });
});
