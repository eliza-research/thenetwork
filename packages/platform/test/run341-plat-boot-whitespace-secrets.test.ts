import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

describe("plat-boot-whitespace-secrets", () => {
  test("plat-boot-whitespace-secrets", () => {
    const pad = " ".repeat(64);
    const problems = bootConfigProblems({ PLATFORM_ENV: "production", TURNSTILE_SECRET_KEY: "t", DATABASE_URL: "postgres://x", PLATFORM_PROXY_SECRET: `${pad}short${pad}`, PLATFORM_HASH_KEY: `${pad}short${pad}`, PLATFORM_SESSION_SECRET: `${pad}short${pad}`, SURPLUS_API_KEY: "k" });
    expect(problems.some(p => p.includes("PLATFORM_PROXY_SECRET"))).toBe(true);
    expect(problems.some(p => p.startsWith("PLATFORM_HASH_KEY"))).toBe(true);
    expect(problems.some(p => p.includes("PLATFORM_SESSION_SECRET"))).toBe(true);
  });
});
