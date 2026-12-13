import { describe, expect, test } from "vitest";
import { sentencesOf } from "../src/classify.ts";

describe("sentencesOf abbreviations", () => {
  test("an abbreviation period is not a sentence end", () => {
    expect(sentencesOf("Dr. Smith said no. Yes please.").map(s => s.text.trim())).toEqual(["Dr. Smith said no.", "Yes please."]);
    expect(sentencesOf("Meet e.g. Friday. No thanks.").map(s => s.text.trim())).toEqual(["Meet e.g. Friday.", "No thanks."]);
    expect(sentencesOf("Yes. No.").map(s => s.text.trim())).toEqual(["Yes.", "No."]);
  });
});
