import { describe, expect, test } from "vitest";
import { looksLikeCaptchaOrBlock } from "../src/external-recs/types.ts";

describe("looksLikeCaptchaOrBlock", () => {
  test("a JSON payload mentioning captcha/access denied is content, not a block", () => {
    expect(looksLikeCaptchaOrBlock(200, JSON.stringify([{ title: "Captcha Art Workshop" }]))).toBe(false);
    expect(looksLikeCaptchaOrBlock(200, JSON.stringify({ title: "Access Denied: a photo exhibit" }))).toBe(false);
    expect(looksLikeCaptchaOrBlock(503, JSON.stringify({ error: "captcha" }))).toBe(false);
  });

  test("HTML challenge pages and hard block statuses still count", () => {
    expect(looksLikeCaptchaOrBlock(200, "<html>Please verify you are human</html>")).toBe(true);
    expect(looksLikeCaptchaOrBlock(503, "<html>captcha</html>")).toBe(true);
    expect(looksLikeCaptchaOrBlock(403, JSON.stringify({ error: "forbidden" }))).toBe(true);
    expect(looksLikeCaptchaOrBlock(200, "<html>Community picnic</html>")).toBe(false);
  });
});
