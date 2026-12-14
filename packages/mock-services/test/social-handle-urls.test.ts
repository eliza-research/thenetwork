import { describe, expect, it } from "vitest";
import { normalizeSocialHandle } from "../src/world/population.ts";

describe("normalizeSocialHandle profile URLs", () => {
  it("reads the handle from X, Instagram, and Reddit profile URLs", () => {
    for (const raw of [
      "https://x.com/@TestUser/",
      "https://www.twitter.com/TestUser?lang=en",
      "x.com/TestUser#posts",
      "https://www.instagram.com/TestUser/?hl=en",
      "instagram.com/TestUser",
      "https://www.reddit.com/user/TestUser/",
      "reddit.com/u/TestUser",
    ]) {
      expect(normalizeSocialHandle(raw), raw).toBe("testuser");
    }
  });

  it("keeps existing spellings and does not strip lookalike hosts", () => {
    expect(normalizeSocialHandle("@TestUser")).toBe("testuser");
    expect(normalizeSocialHandle("u/TestUser")).toBe("testuser");
    expect(normalizeSocialHandle("x:TestUser")).toBe("testuser");
    expect(normalizeSocialHandle("https://evilx.com/TestUser")).not.toBe("testuser");
    expect(normalizeSocialHandle("https://x.com.evil.com/TestUser")).not.toBe("testuser");
  });
});
