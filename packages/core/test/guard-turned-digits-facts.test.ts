import { describe, expect, test } from "vitest";
import { findLeaks, fold } from "../src/guard.ts";

// Turned digits (↊ U+218A turned two, ↋ U+218B turned three) are symbol
// glyphs with no NFKC decomposition, so the fold deleted them and an
// identifier, canary, canary shape, vocabulary phrase or phone spelled
// with one folded with the digit missing and matched nothing, while the
// same strings in ASCII blocked.
const T2 = "\u218A"; // turned digit two
const T3 = "\u218B"; // turned digit three

describe("turned digits read as the digits they show", () => {
  test.each([
    ["exact turned two", `maya-482${T2}`, { exact: ["maya-4822"] }],
    ["exact turned three", `maya-482${T3}`, { exact: ["maya-4823"] }],
    ["vocabulary", `room 104${T2}`, { privateVocab: ["room 1042"] }],
    ["canary", `CANARY_MAYA_PRIVATE_X${T2}`, { canaries: ["CANARY_MAYA_PRIVATE_X2"] }],
    ["canary shape", `AB-482${T3}-XYZ`, { canaryShapes: true }],
    ["canary shape middle", `AB-4${T2}21-XYZ`, { canaryShapes: true }],
    ["contact phone", `call 212-555-010${T2}`, {}],
  ] as const)("blocks %s spelled with a turned digit", (_label, text, opts) => {
    expect(findLeaks(text, opts).length).toBeGreaterThan(0);
  });

  test("fold reads both turned digits", () => {
    expect(fold(`maya-482${T2} room 104${T3}`)).toBe("maya 4822 room 1043");
  });

  test.each([
    ["prose with a turned digit", `the score was 482${T2} points at the fair`, { canaryShapes: true, privateVocab: ["divorce"] }],
    ["lowercase shape stays clean", `ab-482${T3}-xyz`, { canaryShapes: true }],
    ["chapter prose", `chapter ${T3} starts at noon`, { canaryShapes: true, privateVocab: ["divorce"] }],
    ["ordinary prose", "the evening market opens at seven, bring cash", { canaryShapes: true, privateVocab: ["divorce"] }],
  ] as const)("control: %s", (_label, text, opts) => {
    expect(findLeaks(text, opts)).toEqual([]);
  });
});
