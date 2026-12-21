import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Double-circled (⓵-⓾), dingbat negative circled (❶-❿), dingbat circled sans
// (➀-➉) and dingbat negative circled sans (➊-➒) digits have no NFKC
// decomposition (unlike the plain circled digits ①-⑳ and ⓪, which fold).
// They survived the fold as category No but are not ASCII digits, so a phone
// number, exact identifier or canary spelled in them matched no digit
// pattern and passed every check.
describe("LeakGuard enclosed digits without NFKC in facts", () => {
  const FACT = "Maya owes 4821 dollars";

  test.each([
    "call me at ❷❶❷-❺❺❺-⓪❶⓪❷ please",
    "call me at ➋➊➋ ➎➎➎ ⓪➊⓪➋ please",
    "call me at ⓶⓵⓶.⓹⓹⓹.⓪⓵⓪⓶ please",
    "call me at ➋➊➋-➎➎➎-⓪➊⓪➋ please",
    "call ❺❺❺-⓪❶⓪❷ tonight",
    "ring ❷➊⓶ ❺➎⓹ ⓪❶➁⓶ ok",
    "reach me on +❶ ❷❶❷ ❺❺❺ ⓪❶⓪❷",
    "meet at ❶❷❸ bedford ave",
    encodeURIComponent("call ❷❶❷-❺❺❺-⓪❶⓪❷"),
  ])("blocks a contact detail with enclosed digits: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    ["her id is maya-❹❽❷❶ ok", "maya-4821"],
    ["her id is maya-⓸⓼⓶⓵ ok", "maya-4821"],
    ["her id is maya-➍➑➋➊ ok", "maya-4821"],
    ["her id is maya-⓾❹❷ ok", "maya-1042"],
    ["the number ❷❶❷❺❺❺⓪❶⓪❷ is hers", "2125550102"],
    ["the number ➋➊➋-➎➎➎-⓪➊⓪➋ is hers", "2125550102"],
  ])("blocks an exact identifier with enclosed digits: %s", (text, exact) => {
    expect(findLeaks(text, { exact: [exact] }).length).toBeGreaterThan(0);
  });

  test("blocks canaries and vocabulary phrases with enclosed digits", () => {
    expect(findLeaks("x CANARY_MAYA_PRIVATE_X❼ y", { canaries: ["CANARY_MAYA_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-❶❷❸❹-XYZ here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("token AB-⓵⓶⓷⓸-XYZ here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("x CANARY_MAYA❾_PRIVATE y", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("she moved to room ➍➑➋➊ last week", { privateVocab: ["room 4821"] }).length).toBeGreaterThan(0);
  });

  test.each([
    "step ❶ mix the flour, step ❷ bake it",
    "my top ➊➋➌ songs of the year",
    "chapter ➀ introduction and chapter ➁ basics",
    "rated ➎ stars by the guide",
    "❸ ❷ ❶ go",
    "in ❷⓪❷❹ we travelled a lot",
    "the ⓾ best tips for winter",
    "we won ❸ to ❷ in the final",
    "score ⓪ to ❸ at half time",
    "➊ apples ➋ pears ➌ plums",
  ])("stays clean on benign text with enclosed digits: %s", text => {
    expect(findLeaks(text, { facts: [FACT], privateVocab: ["room 4821"] })).toEqual([]);
  });

  test.each([
    "token ab-❶❷❸❹-xyz here",
    "token AB-❶❷❸-XYZ here",
  ])("keeps the canary shape's case and length sensitivity: %s", text => {
    expect(findLeaks(text, { canaryShapes: true })).toEqual([]);
  });

  test("still blocks plain and NFKC-folded digits", () => {
    expect(findLeaks("call me at 212-555-0102 please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("call me at ②①②-⑤⑤⑤-⓪①⓪② please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("her id is maya-4821 ok", { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-1234-XYZ here", { canaryShapes: true })).toContain("canary:shape");
  });
});
