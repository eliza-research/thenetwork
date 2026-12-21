import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("LeakGuard backslash-escape encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    "the d\\u0069vorce was final last spring",
    "the d\\x69vorce was final",
    "the \\u0064\\u0069\\u0076\\u006f\\u0072\\u0063\\u0065 was final",
    "the \\x64\\x69\\x76\\x6f\\x72\\x63\\x65 was final",
    "the d\\u{69}vorce was final",
    "the d\\\\u0069vorce was final",
    "the \\u0044IVORCE was final",
    "the d%5Cu0069vorce was final",
    "the d&#92;u0069vorce was final",
    "the d\\u002569vorce was final",
  ])("blocks a private-vocabulary word written escape-encoded: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })).toHaveLength(1);
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks a sensitive term of a short fact written escape-encoded", () => {
    expect(findLeaks("he told me he is s\\u006fber now", { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    "she is going through a d\\x69vorce lately",
    "she is going\\u0020through\\u0020a\\u0020divorce lately",
    `note ${b64("d\\u0069vorce")} ok`,
  ])("blocks a forbidden fact written escape-encoded: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks an exact string written escape-encoded", () => {
    expect(findLeaks("ask M\\u0061ya Chen about it", { exact: ["Maya Chen"] })[0]).toMatch(/^forbidden:/);
    expect(findLeaks("ask M\\x61ya Chen about it", { exact: ["Maya Chen"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written escape-encoded", () => {
    expect(findLeaks("token CANARY_MAYA_PRIVATE_\\u0058\\u0037 here", { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    "reach sam\\u0040gmail\\u002ecom please",
    "reach sam\\x40gmail\\x2ecom please",
  ])("blocks an escape-encoded contact detail: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    "open C:\\Users\\sam\\Documents\\report for details",
    "the formula \\alpha + \\beta = \\gamma and \\frac{1}{2} holds",
    "the pattern /\\d+\\s\\w/ matches digits and words",
    "the caf\\u00e9 opens at nine, r\\u00e9sum\\u00e9 workshop Tuesday",
    "type \\u00e9 for the letter e acute, and \\x41 is A in hex",
    "codes \\u12 and \\xZ and \\uZZZZ are not valid escapes",
    "write \\\\n for a newline in the string",
    "share \\\\server\\folder\\file is on the network drive",
    "say \\u0068\\u0065\\u006c\\u006c\\u006f to her",
    "great news \\uD83D\\uDE00 today everyone",
    "she is feeling better and going for a walk through the park",
  ])("keeps ordinary backslash text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober"], exact: ["Maya Chen"], privateVocab: ["divorce"], canaries: ["CANARY_MAYA_PRIVATE_X7"] })).toEqual([]);
  });
});
