import { describe, expect, test } from "vitest";
import { looksLikeCaptchaOrBlock } from "../src/external-recs/types.ts";

describe("plat-captcha-success-content", () => {
  test("plat-captcha-success-content", () => {
    expect(looksLikeCaptchaOrBlock(200, "Talk: Access Denied and the history of captcha")).toBe(false);
    expect(looksLikeCaptchaOrBlock(503, "Please verify you are human")).toBe(true);
    expect(looksLikeCaptchaOrBlock(403, "ok")).toBe(true);
    expect(looksLikeCaptchaOrBlock(404, "not found")).toBe(false);
  });
});
