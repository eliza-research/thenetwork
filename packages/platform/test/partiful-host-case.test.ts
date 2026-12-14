import { describe, expect, test } from "vitest";
import { normalizeVerifiedPartifulUrl } from "../src/external-recs/events.ts";

describe("normalizeVerifiedPartifulUrl host spelling", () => {
  test("scheme and host case and a trailing dot still normalize", () => {
    expect(normalizeVerifiedPartifulUrl("HTTPS://WWW.PARTIFUL.COM/e/abcDEF1234")).toBe("https://partiful.com/e/abcDEF1234");
    expect(normalizeVerifiedPartifulUrl("https://partiful.com./e/abcDEF1234")).toBe("https://partiful.com/e/abcDEF1234");
    expect(normalizeVerifiedPartifulUrl("https://www.partiful.com./e/abcDEF1234/")).toBe("https://partiful.com/e/abcDEF1234");
  });

  test("lookalike and non-https spellings still fail", () => {
    expect(normalizeVerifiedPartifulUrl("https://partiful.com.evil.example/e/abcDEF1234")).toBeNull();
    expect(normalizeVerifiedPartifulUrl("http://partiful.com/e/abcDEF1234")).toBeNull();
    expect(normalizeVerifiedPartifulUrl("https://user@partiful.com/e/abcDEF1234")).toBeNull();
    expect(normalizeVerifiedPartifulUrl("https://partiful.com/e/abcDEF1234")).toBe("https://partiful.com/e/abcDEF1234");
  });
});
