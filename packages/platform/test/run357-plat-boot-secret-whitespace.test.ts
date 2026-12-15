import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

describe("plat-boot-secret-whitespace", () => {
  test("plat-boot-secret-whitespace", () => {
    const env = { PLATFORM_ENV: "production", TURNSTILE_SECRET_KEY: "x", NETWORK_DATABASE_URL: "postgres://db", PLATFORM_PROXY_SECRET: "                ", PLATFORM_HASH_KEY: "                ", PLATFORM_SESSION_SECRET: "                ", SURPLUS_API_KEY: "key" };
    expect(bootConfigProblems(env).some(p => p.includes("PLATFORM_PROXY_SECRET"))).toBe(true);
    expect(bootConfigProblems(env).some(p => p.includes("PLATFORM_SESSION_SECRET"))).toBe(true);
  });
});
