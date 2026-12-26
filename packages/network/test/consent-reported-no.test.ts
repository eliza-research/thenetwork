import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";

describe("consentOf reported \"no from him\" replies", () => {
  test("a third-person \"no from him/her/them\" is reported speech, not the speaker's refusal", () => {
    for (const reply of [
      "that's a no from him",
      "it's a no from her",
      "gonna be a no from them",
      "hard no from him",
      "that's a no from ana",
      "that's a no from him, thanks",
    ]) {
      expect(consentOf(reply), reply).toEqual({ answer: "unclear", why: "none" });
    }
    expect(consentOf("that's a no from him, but yes from me")).toEqual({ answer: "yes", why: "affirm" });
  });

  test("first-person and bare \"that's a no\" refusals still refuse", () => {
    for (const reply of ["that's a no", "that's a no from me", "that's a no from us", "hard no", "no from him"]) {
      const want = reply === "no from him" ? { answer: "unclear", why: "none" } : { answer: "no", why: "refusal" };
      expect(consentOf(reply), reply).toEqual(want);
    }
  });
});
