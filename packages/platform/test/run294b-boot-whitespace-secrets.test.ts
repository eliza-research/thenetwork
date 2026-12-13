import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

describe("boot config whitespace secrets", () => {
  test("space-only secrets are reported however long they are", () => {
    const blank = bootConfigProblems({
      PLATFORM_ENV: "production",
      PLATFORM_PROXY_SECRET: " ".repeat(40),
      PLATFORM_HASH_KEY: " ".repeat(41),
      PLATFORM_SESSION_SECRET: " ".repeat(42),
    });
    expect(blank.some(p => p.startsWith("PLATFORM_PROXY_SECRET"))).toBe(true);
    expect(blank.some(p => p.startsWith("PLATFORM_HASH_KEY"))).toBe(true);
    expect(blank.some(p => p.startsWith("PLATFORM_SESSION_SECRET"))).toBe(true);
    const real = bootConfigProblems({
      PLATFORM_ENV: "production",
      PLATFORM_PROXY_SECRET: "synthetic-proxy-secret-0123456789abcdef",
      PLATFORM_HASH_KEY: "synthetic-hash-key-0123456789abcdef00",
      PLATFORM_SESSION_SECRET: "synthetic-session-secret-0123456789ab",
    });
    expect(real.some(p => p.startsWith("PLATFORM_PROXY_SECRET"))).toBe(false);
    expect(real.some(p => p.startsWith("PLATFORM_HASH_KEY"))).toBe(false);
    expect(real.some(p => p.startsWith("PLATFORM_SESSION_SECRET"))).toBe(false);
  });
});
