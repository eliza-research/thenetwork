import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Negative circled (U+1F150-U+1F169) and negative squared (U+1F170-U+1F189)
// letters are white-on-black letterforms with no NFKC decomposition, so
// they used to fold to nothing while every reader saw the letters.
const nc = (s: string) => [...s].map(c => c >= "a" && c <= "z" ? String.fromCodePoint(0x1f150 + c.charCodeAt(0) - 97) : c).join("");
const ns = (s: string) => [...s].map(c => c >= "a" && c <= "z" ? String.fromCodePoint(0x1f170 + c.charCodeAt(0) - 97) : c).join("");

describe("LeakGuard negative circled and squared letters in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    `note ${nc("divorce")} end`,
    ns("night market"),
    `d${nc("ivorce")}`,
    nc("divorce") + " " + ns("divorce"),
  ])("blocks a private-vocabulary word in negative circled/squared letters: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce", "night market"] }).length).toBeGreaterThan(0);
  });

  test.each([
    [ns("sober"), "Sam is sober"],
    [nc("cancer"), "Ruth has cancer"],
  ])("blocks a sensitive term of a short fact in negative letters: %s", (text, fact) => {
    expect(findLeaks(text, { facts: [fact] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks the full fact, exact identifiers and canaries in negative letters", () => {
    expect(findLeaks(nc(FACT.toLowerCase()), { facts: [FACT] }).length).toBeGreaterThan(0);
    expect(findLeaks(`${nc("maya")}-4821`, { exact: ["maya-4821"] }).length).toBeGreaterThan(0);
    expect(findLeaks(ns("canary maya private x7"), { canaries: ["CANARY_MAYA_PRIVATE_X7"] }).length).toBeGreaterThan(0);
    expect(findLeaks(nc("canary") + "_maya_private_x7", { canaryShapes: true })).toContain("canary:shape");
  });

  test.each([
    `hi ${nc("sam")}@${nc("gmail")}.${nc("com")} bye`,
    `123 ${nc("bedford")} ave`,
    `${ns("example")}.com`,
  ])("blocks a contact detail in negative letters: %s", text => {
    expect(findLeaks(text, {})[0]).toMatch(/^contact:/);
  });

  test.each([
    "my blood type is 🅰 positive",
    "🆗 sounds good, see you at five",
    "that jacket is 🆒",
    "great job 🎉 well done",
    "the evening market opens at seven, bring cash",
    nc("ab"),
  ])("allows ordinary text with decorative letters: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"], facts: [FACT] })).toEqual([]);
  });
});
