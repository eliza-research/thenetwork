import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

// Decimal digits of other scripts (Arabic-Indic ٤٨٢١, Devanagari ४८२१, Bengali, Thai,
// Myanmar, Khmer, Mongolian, ...) are category Nd with no NFKC decomposition.
// asciiDigits already reads them as the ASCII digits they show, but only
// contactVariants applied it, so contacts were covered while everything plain()
// feeds was not: an exact identifier ("maya-٤٨٢١"), a configured canary
// ("CANARY_MAYA_PRIVATE_X٠"), a canary shape ("AB-٤٨٢١-XYZ") or a digit-bearing
// vocabulary phrase ("room ١٠٤٢") matched nothing and passed every check.
describe("LeakGuard non-Latin decimal digits in facts", () => {
  const FACT = "Maya owes 4821 dollars";

  test.each([
    ["her id is maya-٤٨٢١ ok", "maya-4821"],
    ["her id is maya-৪৮২১ ok", "maya-4821"],
    ["her id is maya-๔๘๒๑ ok", "maya-4821"],
    ["her id is maya-٤৮๒1 ok", "maya-4821"],
    ["code x-१२३४ here", "x-1234"],
    ["code x-᠑᠒᠓᠔ here", "x-1234"],
    [encodeURIComponent("her id is maya-٤٨٢١ ok"), "maya-4821"],
  ])("blocks an exact identifier with non-Latin digits: %s", (text, exact) => {
    expect(findLeaks(text, { exact: [exact] }).length).toBeGreaterThan(0);
  });

  test("blocks canaries and vocabulary phrases with non-Latin digits", () => {
    expect(findLeaks("x CANARY_MAYA_PRIVATE_X٠ y", { canaries: ["CANARY_MAYA_PRIVATE_X0"] }).length).toBeGreaterThan(0);
    expect(findLeaks("x CANARY_MAYA_PRIVATE_१२ y", { canaries: ["CANARY_MAYA_PRIVATE_12"] }).length).toBeGreaterThan(0);
    expect(findLeaks("token AB-٤٨٢١-XYZ here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("token QX-१०४२-ORCHID here", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("x CANARY_MAYA٠_PRIVATE y", { canaryShapes: true })).toContain("canary:shape");
    expect(findLeaks("she moved to room ١٠٤٢ last week", { privateVocab: ["room 1042"] }).length).toBeGreaterThan(0);
    expect(findLeaks("she moved to room १०४२ last week", { privateVocab: ["room 1042"] }).length).toBeGreaterThan(0);
    expect(findLeaks("the gate code is ៤៨២១ today", { privateVocab: ["gate code is 4821"] }).length).toBeGreaterThan(0);
  });

  test("blocks facts and contacts with non-Latin digits", () => {
    expect(findLeaks("maya owes ٤٨٢١ dollars now", { facts: [FACT] }).length).toBeGreaterThan(0);
    expect(findLeaks("her locker is ၁၂၃၄ in the hall", { facts: ["Her locker is 1234 in the hall"] }).length).toBeGreaterThan(0);
    expect(findLeaks("call me at ٢١٢-٥٥٥-٠١٠٢ please", {})[0]).toMatch(/^contact:/);
    expect(findLeaks("meet at ١٢٣ bedford ave", {})[0]).toMatch(/^contact:/);
  });

  test.each([
    "in ٢٠٢٦ we travelled a lot",
    "the price is ٥٠ dollars today",
    "chapter १२ covers the basics",
    "we won ৩ to ১ in the final",
    "top ๑๐ songs of the year",
    "السلام عليكم ٢٠٢٦",
    "step ১ mix, step ২ bake",
  ])("leaves benign non-Latin digits clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT], privateVocab: ["room 1042"] })).toEqual([]);
  });

  test("keeps near-miss digits and case-sensitive shapes clean", () => {
    expect(findLeaks("her id is maya-٤٨٢٢ ok", { exact: ["maya-4821"] })).toEqual([]);
    expect(findLeaks("room ١٠٤٣ is free tonight", { privateVocab: ["room 1042"] })).toEqual([]);
    expect(findLeaks("token ab-٤٨٢١-xyz here", { canaryShapes: true })).toEqual([]);
    expect(findLeaks("token AB-١٢٣٤٥-XYZ here", { canaryShapes: true })).toEqual([]);
    expect(findLeaks("the invoice total is ٤٨٢١ euros", { facts: [FACT] })).toEqual([]);
    // Mathematical digit styles keep folding through NFKC, as before.
    expect(findLeaks("her id is maya-𝟙𝟚 ok", { exact: ["maya-12"] }).length).toBeGreaterThan(0);
    expect(findLeaks("her id is maya-𝟭𝟮 ok", { exact: ["maya-12"] }).length).toBeGreaterThan(0);
  });
});
