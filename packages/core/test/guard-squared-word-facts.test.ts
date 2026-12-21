import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Squared word glyphs (U+1F191-U+1F19A: CL, COOL, FREE, ID, NEW, NG, OK, SOS,
// UP!, VS) and the other enclosed multi-letter glyphs without an NFKC
// decomposition (CC, P, IC, PA, SA, WC) used to fold to nothing while every
// reader saw the word, so a secret spelled with one leaked.
describe("LeakGuard squared word glyphs in facts", () => {
  const FACT = "the new id arrived";

  test.each([
    ["note \u{1F193} end", ["free"]],
    ["that jacket is \u{1F192}", ["cool"]],
    ["bring your \u{1F195} \u{1F194} tomorrow", ["new id"]],
    ["he sent an \u{1F198} last night", ["sos"]],
  ])("blocks a private-vocabulary word spelled with a squared word glyph: %s", (text, vocab) => {
    expect(findLeaks(text, { privateVocab: vocab }).length).toBeGreaterThan(0);
  });

  test("blocks facts whose content words are squared word glyphs", () => {
    expect(findLeaks("the \u{1F195} \u{1F194} arrived", { facts: [FACT] }).length).toBeGreaterThan(0);
    expect(findLeaks("\u{1F193} clinic", { facts: ["free clinic visit"] }).length).toBeGreaterThan(0);
  });

  test.each([
    ["\u{1F193}-4821", "free-4821"],
    ["\u{1F193}dom-4821", "freedom-4821"],
    ["\u{1F197}lahoma-7", "oklahoma-7"],
    ["\u{1F191}-4821", "cl-4821"],
    ["\u{1F196}-4821", "ng-4821"],
    ["\u{1F197}-4821", "ok-4821"],
    ["\u{1F198}-9911", "sos-9911"],
    ["\u{1F199}-4821", "up-4821"],
    ["\u{1F19A}-4821", "vs-4821"],
    ["\u{1F194}-4821", "id-4821"],
    ["\u{1F18B}-4821", "ic-4821"],
    ["\u{1F18C}-4821", "pa-4821"],
    ["\u{1F18D}-4821", "sa-4821"],
    ["\u{1F18F}-4821", "wc-4821"],
    ["\u{1F16D}-9911", "cc-9911"],
    ["\u{1F18A}-4821", "p-4821"],
  ])("blocks an exact identifier spelled with an enclosed word glyph: %s", (text, exact) => {
    expect(findLeaks(text, { exact: [exact] }).length).toBeGreaterThan(0);
  });

  test("blocks canaries and canary shapes spelled with squared word glyphs", () => {
    expect(findLeaks("CANARY_\u{1F193}_PRIVATE_X7", { canaries: ["CANARY_FREE_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("CANARY_\u{1F199}_PRIVATE_X7", { canaries: ["CANARY_UP_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks("\u{1F194}-4821-XYZ", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("canary_\u{1F193}_x7", { canaryShapes: true })).toContain("canary:shape");
  });

  test.each([
    "dm me @\u{1F193} please",
    "123 \u{1F193} ave",
    "4821 \u{1F195} street",
  ])("blocks a contact detail spelled with a squared word glyph: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    "\u{1F197} sounds good, see you at five",
    "that jacket is \u{1F192}",
    "my \u{1F195} phone arrived today",
    "lakers \u{1F19A} celtics tonight",
    "the \u{1F198} movie was great",
    "wake \u{1F199} early tomorrow",
    "the evening market opens at seven, bring cash",
  ])("allows ordinary text with squared word glyphs: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"], facts: ["Maya is going through a divorce"], exact: ["maya-4821"], canaries: ["CANARY_MAYA_PRIVATE_X7"], canaryShapes: true })).toEqual([]);
  });
});
