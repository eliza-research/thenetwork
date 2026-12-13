import { describe, expect, test } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";
describe("parseAdult18PlusAnswer age phrasings", () => {
  test("my age is / aged phrasings confirm adults, not minors", () => {
    for (const s of ["my age is 25", "aged 25", "I am aged 25", "I'm 25"]) {
      expect(parseAdult18PlusAnswer(s), s).toBe(true);
    }
    for (const s of ["my age is 17", "aged 17"]) {
      expect(parseAdult18PlusAnswer(s), s).toBe(false);
    }
  });
});
