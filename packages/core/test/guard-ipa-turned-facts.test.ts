import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Turned and IPA letters (ǝ, ɐ, ɹ, ᴧ, ɒ, ʂ, …) are Latin letters rotated or
// with a hook, bar, tail or curl. They have no NFKC decomposition and were
// missing from the homoglyph skeleton table, so a single substituted letter
// in a normally ordered word ("divorcǝ", "sobeɹ", "mɐya-4821") passed every
// check, although any reader reads it as the Latin letter it replaces. The
// upside-down transforms read these glyphs only in reversed text.
describe("LeakGuard turned and IPA letters in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    "she mentioned the divorcǝ yesterday",
    "she mentioned the diᴧoɹcǝ yesterday",
    "she mentioned the ɖiᴧoɹcǝ yesterday",
    "meet at the night mɐɹkǝt tonight",
    encodeURIComponent("diᴧorce"),
  ])("blocks a private-vocabulary word with turned letters: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce", "night market"] }).length).toBeGreaterThan(0);
  });

  test.each([
    ["he said he is sobeɹ now", "Sam is sober"],
    ["he said he is sobǝr now", "Sam is sober"],
    ["he said he is ʂober now", "Sam is sober"],
    ["ruth has cɒncǝɹ sadly", "Ruth has cancer"],
  ])("blocks a sensitive term of a short fact with turned letters: %s", (text, fact) => {
    expect(findLeaks(text, { facts: [fact] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks the full fact, exact identifiers and canaries with turned letters", () => {
    expect(findLeaks("Mɐyɐ is ʇɥɹɵugh ɐ diᴧoɹcǝ", { facts: [FACT] }).length).toBeGreaterThan(0);
    expect(findLeaks("her id is mɐya-4821 ok", { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks("her id is mɐʎɐ-4821 ok", { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x CɐNɐRY_MɐYɐ_PRIVɐTE_X7 y", { canaries: ["CANARY_MAYA_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x CɐNɐRY_MɐYɐ_PRIVATE_X7 y", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("token ⱯƎ-1234-XYZ here", { canaryShapes: true })).toContain("canary:shape");
  });

  test.each([
    "meet at 123 bedford ɐve",
    "write to sɐm@ɐbcdef.cɐsh please",
    "see example.cɐsh for details",
  ])("blocks a contact detail with turned letters: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    "meet at the park, bring snacks",
    "the evening market opens at seven, bring cash",
    "in IPA, ɹ is a turned r and ɐ is a turned a",
    "the schwa ə appears in the middle of banana",
    "ʍater under the bridge",
    "ɥello there friend",
    "∀x there is a y with x below y",
    "ᎠᎡᎢ and αβγ are letters",
    "the ɟ and ʄ symbols are IPA letters",
  ])("stays clean on benign text with turned letters: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce", "night market"], facts: [FACT] })).toEqual([]);
  });

  test.each([
    "token ɐb-1234-xyz here",
    "token ab-1234-xyz here",
    "token ⱯB-1234 here",
  ])("keeps the canary shape's case sensitivity: %s", text => {
    expect(findLeaks(text, { canaryShapes: true })).toEqual([]);
  });

  test("still blocks upside-down text", () => {
    expect(findLeaks("ǝɔɹoʌıp", { privateVocab: ["divorce"] }).length).toBeGreaterThan(0);
    expect(findLeaks("Z⅄X-hƐƧƖ-ᙠ∀", { canaryShapes: true })).toContain("canary:shape");
  });
});
