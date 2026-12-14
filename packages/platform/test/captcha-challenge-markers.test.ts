import { describe, expect, test } from "vitest";
import { looksLikeCaptchaOrBlock } from "../src/external-recs/types.ts";

describe("captcha or block markers", () => {
  test("common challenge page wording is a block", () => {
    for (const body of [
      "<title>Please verify you are a human</title>",
      "Are you a robot? Complete the check to continue.",
      "Checking your browser before accessing the site.",
      "Performing security verification. This may take a few seconds.",
      "Please verify you are human",
    ]) {
      expect(looksLikeCaptchaOrBlock(200, body), body).toBe(true);
    }
    for (const body of [
      "Senior Backend Engineer. Verify you are eligible to work in the US.",
      "A robot demonstration and a browser workshop for members.",
      "Security verification experience is a plus for this role.",
    ]) {
      expect(looksLikeCaptchaOrBlock(200, body), body).toBe(false);
    }
    expect(looksLikeCaptchaOrBlock(403, "Senior Backend Engineer")).toBe(true);
  });
});
