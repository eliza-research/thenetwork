import { describe, expect, test } from "vitest";
import { findLeaks, fold } from "../src/guard.ts";

// Reversed C (U+2183 capital, U+2184 small) is a Latin letterform with no
// NFKC decomposition, unlike the Roman numerals U+2160-U+217F, which NFKC
// folds to letters. It was missing from the confusables table (its IPA
// look-alike U+0254 already mapped to c), so a word, identifier, canary,
// canary shape or contact spelled with it folded with the glyph intact and
// matched nothing, while every other c spelling blocked.
const C = "\u2183"; // capital reversed C
const c = "\u2184"; // small reversed C

describe("reversed C reads as c", () => {
  test.each([
    ["vocabulary", `going through a divor${c}e`, { privateVocab: ["divorce"] }],
    ["vocabulary capital", `DIVOR${C}E`, { privateVocab: ["divorce"] }],
    ["exact", `maya-${c}edar`, { exact: ["maya-cedar"] }],
    ["exact capital", `MAYA-${C}EDAR`, { exact: ["maya-cedar"] }],
    ["canary", `${C}ANARY_MAYA_PRIVATE_X7`, { canaries: ["CANARY_MAYA_PRIVATE_X7"] }],
    ["canary shape prefix", `A${C}-4821-XYZ`, { canaryShapes: true }],
    ["canary shape suffix", `AB-4821-XY${C}`, { canaryShapes: true }],
    ["contact", `sam@${c}om.example`, {}],
  ] as const)("blocks %s spelled with reversed C", (_label, text, opts) => {
    expect(findLeaks(text, opts).length).toBeGreaterThan(0);
  });

  test("fold reads both cases as c", () => {
    expect(fold(`divor${c}e ${C}at`)).toBe("divorce cat");
  });

  test.each([
    ["lowercase shape stays clean", `a${c}-4821-xyz`, { canaryShapes: true, privateVocab: ["divorce"] }],
    ["mixed shape stays clean", `A${c}-4821-xyz`, { canaryShapes: true }],
    ["prose with reversed C", `the ${c}at sat on the mat`, { canaryShapes: true, privateVocab: ["divorce"] }],
    ["roman numeral prose", `chapter \u216B starts at noon`, { canaryShapes: true, privateVocab: ["divorce"] }],
    ["ordinary prose", "the evening market opens at seven, bring cash", { canaryShapes: true, privateVocab: ["divorce"] }],
  ] as const)("control: %s", (_label, text, opts) => {
    expect(findLeaks(text, opts)).toEqual([]);
  });
});
