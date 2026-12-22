import { describe, expect, test } from "bun:test";
import { findLeaks } from "../src/guard.ts";

// The circled numbers on a black square (㉈-㉏, U+3248-U+324F: ten, twenty,
// ..., eighty) have no NFKC decomposition, unlike the plain circled numbers
// beside them (㉑-㉟), which NFKC folds to "21"-"35". They survive the fold
// as category No but are not ASCII digits, so an exact identifier, canary,
// canary shape, vocabulary phrase or phone spelled with one matched no digit
// pattern and passed every check.
describe("LeakGuard black-square circled numbers in facts", () => {
  const FACT = "Maya owes 4821 dollars";

  test.each([
    ["her id is maya-㉈42 ok", "maya-1042"],
    ["her id is maya-㉉42 ok", "maya-2042"],
    ["her id is maya-㉊42 ok", "maya-3042"],
    ["her id is maya-㉋42 ok", "maya-4042"],
    ["her id is maya-㉌42 ok", "maya-5042"],
    ["her id is maya-㉍42 ok", "maya-6042"],
    ["her id is maya-㉎42 ok", "maya-7042"],
    ["her id is maya-㉏42 ok", "maya-8042"],
    ["code ㉏ here", "80"],
    [encodeURIComponent("maya-㉈42"), "maya-1042"],
  ])("blocks an exact identifier with a black-square number: %s", (text, exact) => {
    expect(findLeaks(text, { exact: [exact] }).length).toBeGreaterThan(0);
  });

  test.each([
    "call me at 212-555-㉈02 please",
    "call 555-㉈02 tonight",
    "reach me on +1 212 555 ㉈02",
  ])("blocks a contact detail with a black-square number: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test("blocks canaries and vocabulary phrases with black-square numbers", () => {
    expect(findLeaks("x CANARY_MAYA_㉈ y", { canaries: ["CANARY_MAYA_10"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-㉈34-XYZ here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("she moved to room ㉈42 last week", { privateVocab: ["room 1042"] }).length).toBeGreaterThan(0);
    expect(findLeaks("she moved to room ㉍2 last week", { privateVocab: ["room 602"] }).length).toBeGreaterThan(0);
  });

  test.each([
    "step ㉈ mix the flour, step ㉉ bake it",
    "rated ㉏ out of ㉏ by critics",
    "chapter ㉑ covers the basics",
    "the ㉐ company announced results",
    "top ㉋ songs of the year",
    "we won ㉊ to ㉈ in the final",
  ])("stays clean on benign text with black-square numbers: %s", text => {
    expect(findLeaks(text, { facts: [FACT], privateVocab: ["room 1042"] })).toEqual([]);
  });

  test.each([
    "token ab-㉈34-xyz here",
    "token AB-㉈345-XYZ here",
  ])("keeps the canary shape's case and length sensitivity: %s", text => {
    expect(findLeaks(text, { canaryShapes: true })).toEqual([]);
  });

  test("still blocks plain and previously folded enclosed digits", () => {
    expect(findLeaks("call me at 212-555-0102 please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("call me at ❷❶❷-❺❺❺-⓿❶⓿❷ please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("her id is maya-1042 ok", { exact: ["maya-1042"] }).length).toBeGreaterThan(0);
    expect(findLeaks("her id is maya-㉑42 ok", { exact: ["maya-2142"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-1034-XYZ here", { canaryShapes: true })).toContain("canary:shape");
  });
});
