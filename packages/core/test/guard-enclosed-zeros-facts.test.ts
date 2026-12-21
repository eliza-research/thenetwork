import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// The enclosed digits the four families folded earlier leave out have no NFKC
// decomposition either: negative circled numbers eleven to twenty (⓫-⓴,
// U+24EB-U+24F4), the negative circled zero (⓿, U+24FF), the dingbat negative
// circled sans ten (➓, U+2793) and the dingbat sans zeros (🄋 U+1F10B, 🄌
// U+1F10C). They survive the fold as category No but are not ASCII digits, so a
// phone whose zeros are ⓿, an exact identifier with a two-digit glyph or a
// canary spelled with ➓ matched no digit pattern and passed every check.
describe("LeakGuard remaining enclosed digits in facts", () => {
  const FACT = "Maya owes 4821 dollars";

  test.each([
    "call me at ❷❶❷-❺❺❺-⓿❶⓿❷ please",
    "call me at ➋➊➋-➎➎➎-🄋➊🄋➋ please",
    "call me at ⓶⓵⓶.⓹⓹⓹.🄌⓵🄌⓶ please",
    "call ❺❺❺-⓿❶⓿❷ tonight",
    "reach me on +❶ ❷❶❷ ❺❺❺ ⓿❶⓿❷",
    encodeURIComponent("call ❷❶❷-❺❺❺-⓿❶⓿❷"),
  ])("blocks a contact detail with enclosed zeros: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    ["her id is maya-⓫❷ ok", "maya-112"],
    ["her id is maya-⓴❹ ok", "maya-204"],
    ["her id is maya-➓❹❷ ok", "maya-1042"],
    ["her id is maya-❹⓿❷❶ ok", "maya-4021"],
    ["the number ❷❶❷❺❺❺⓿❶⓿❷ is hers", "2125550102"],
    ["code ⓬⓭⓮ here", "121314"],
  ])("blocks an exact identifier with remaining enclosed digits: %s", (text, exact) => {
    expect(findLeaks(text, { exact: [exact] }).length).toBeGreaterThan(0);
  });

  test("blocks canaries and vocabulary phrases with remaining enclosed digits", () => {
    expect(findLeaks("x CANARY_MAYA_PRIVATE_X⓿ y", { canaries: ["CANARY_MAYA_PRIVATE_X0"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-❶⓿❸❹-XYZ here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("token AB-➓❸❹-XYZ here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("x CANARY_MAYA⓿_PRIVATE y", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("she moved to room ➓❹❷ last week", { privateVocab: ["room 1042"] }).length).toBeGreaterThan(0);
    expect(findLeaks("she moved to room ⓫⓿ last week", { privateVocab: ["room 110"] }).length).toBeGreaterThan(0);
  });

  test.each([
    "step ❶ mix the flour, step ❷ bake it",
    "the ⓿th item on the list",
    "rated ➓ out of ➓ by critics",
    "chapter ⓫ covers the basics",
    "we won ⓬ to ❸ in the final",
    "top ⓴ songs of the year",
    "in ❷🄋❷❹ we travelled a lot",
    "🄋🄋🄋 reasons to smile",
  ])("stays clean on benign text with remaining enclosed digits: %s", text => {
    expect(findLeaks(text, { facts: [FACT], privateVocab: ["room 1042"] })).toEqual([]);
  });

  test.each([
    "token ab-❶⓿❸❹-xyz here",
    "token AB-➓❸❹❺-XYZ here",
  ])("keeps the canary shape's case and length sensitivity: %s", text => {
    expect(findLeaks(text, { canaryShapes: true })).toEqual([]);
  });

  test("still blocks plain and previously folded enclosed digits", () => {
    expect(findLeaks("call me at 212-555-0102 please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("call me at ❷❶❷-❺❺❺-⓪❶⓪❷ please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("her id is maya-4821 ok", { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-1234-XYZ here", { canaryShapes: true })).toContain("canary:shape");
  });
});
