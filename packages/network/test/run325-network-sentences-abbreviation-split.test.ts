import { describe, expect, test } from "vitest";
import { sentencesOf } from "../src/classify.ts";

describe("network-sentences-abbreviation-split", () => {
  test("network-sentences-abbreviation-split", () => {
    expect(sentencesOf("Dr. Smith asked me to send money. I refused.").length).toBe(2); expect(sentencesOf("Bring e.g. a jacket. See you there.").length).toBe(2);
    expect(sentencesOf("Hello there. How are you?").length).toBe(2); expect(sentencesOf("One sentence only").length).toBe(1);
  });
});
