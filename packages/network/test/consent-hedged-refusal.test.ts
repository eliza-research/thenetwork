import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";

describe("consentOf hedged refusals", () => {
  test("a hedge clause before the refusal clause reads as hedged, like core parseReply", () => {
    for (const reply of [
      "tal vez, para nada",
      "tal vez, nunca",
      "maybe, no",
      "not sure, no thanks",
      "quizas, no puedo",
      "maybe, can't make it",
      "i don't know, no",
      "depende, no gracias",
      "let me check, no",
    ]) {
      expect(consentOf(reply), reply).toEqual({ answer: "unclear", why: "hedged" });
    }
  });

  test("refusals whose hedge word is part of the refusal, or that come first, still refuse", () => {
    for (const reply of [
      "probably not",
      "maybe another time",
      "can't this week, maybe another time",
      "nah, maybe next time",
      "no, maybe",
      "probably not, no thanks",
      "hmm no",
      "maybe no",
      "para nada",
      "claro que no",
    ]) {
      expect(consentOf(reply), reply).toEqual({ answer: "no", why: "refusal" });
    }
  });

  test("a reversal or a new sentence lets the refusal stand", () => {
    for (const reply of ["maybe, actually no", "maybe, wait, no", "maybe. no", "who is it? no thanks"]) {
      expect(consentOf(reply), reply).toEqual({ answer: "no", why: "refusal" });
    }
  });

  test("mixed, hedged-yes and plain readings are unchanged", () => {
    expect(consentOf("no, yes")).toEqual({ answer: "unclear", why: "mixed" });
    expect(consentOf("maybe, no, yes")).toEqual({ answer: "unclear", why: "mixed" });
    expect(consentOf("maybe, yes")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("yes, maybe")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("maybe, only if ana comes")).toEqual({ answer: "unclear", why: "conditional" });
    expect(consentOf("yes")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("si")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("tal vez")).toEqual({ answer: "unclear", why: "hedged" });
  });
});
