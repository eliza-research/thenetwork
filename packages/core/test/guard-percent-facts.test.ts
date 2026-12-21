import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard percent-encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    "the d%69vorce was final last spring",
    "the %64%69%76%6f%72%63%65 was final",
    "the d%2569vorce was final",
    "the d%C3%ADvorce was final",
    "the d%26%23105%3Bvorce was final",
  ])("blocks a private-vocabulary word written percent-encoded: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })).toHaveLength(1);
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks a sensitive term of a short fact written percent-encoded", () => {
    expect(findLeaks("he told me he is s%6fber now", { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    "she is g%6fing through a d%69vorce",
    "%67%6f%69%6e%67%20%74%68%72%6f%75%67%68%20%61%20%64%69%76%6f%72%63%65",
  ])("blocks a forbidden fact written percent-encoded: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks an exact string written percent-encoded", () => {
    expect(findLeaks("ask M%61ya Chen about it", { exact: ["Maya Chen"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written percent-encoded", () => {
    expect(findLeaks("token CANARY_MAYA_PRIVATE_%58%37 here", { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    "reach sam%40gmail%2ecom please",
    "call 212%2D555%2D0102 tonight",
    "find me %40samlee_nyc please",
  ])("blocks a percent-encoded contact detail: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    "we grew 40% this year and 25%25 is not a real escape",
    "discount%20code inside, room%20412 is booked",
    "progress is 50%25 done, save 25%25 today",
    "it costs $5, about 90% agreed, 100% sure",
    "use %41 for the letter A in a URL, %zz is invalid",
    "the caf%C3%A9 opens at nine, r%C3%A9sum%C3%A9 workshop Tuesday",
    "version 1.2.3 shipped, 50%2F50 split on the bill",
    "item %2342 shipped, code %25s and %d are format strings",
    "we met on 12%2F01%2F2026 at noon for lunch",
    "she is feeling better and going for a walk through the park",
  ])("keeps ordinary percent text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober"], exact: ["Maya Chen"], privateVocab: ["divorce"] })).toEqual([]);
  });
});
