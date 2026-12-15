import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

describe("plat-session-hash-padded-equal", () => {
  test("plat-session-hash-padded-equal", () => {
    const key = "k".repeat(40);
    const problems = bootConfigProblems({ PLATFORM_ENV: "production", PLATFORM_SESSION_SECRET: key + " ", PLATFORM_HASH_KEY: key });
    expect(problems.some(p => p.includes("differs from PLATFORM_HASH_KEY"))).toBe(true);
  });
});
