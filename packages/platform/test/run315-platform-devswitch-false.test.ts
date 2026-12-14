import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

describe("platform-devswitch-false", () => {
  test("platform-devswitch-false", () => {
    const env = { PLATFORM_ENV: "production", PLATFORM_DEV_BYPASS_TURNSTILE: "false" } as never;
    expect(bootConfigProblems(env).some(p => p.includes("PLATFORM_DEV_BYPASS_TURNSTILE"))).toBe(false);
  });
});
