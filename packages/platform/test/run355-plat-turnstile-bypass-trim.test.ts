import { describe, expect, test } from "vitest";
import { devTurnstileBypassFromEnv } from "../src/turnstile.ts";

describe("plat-turnstile-bypass-trim", () => {
  test("plat-turnstile-bypass-trim", () => {
    expect(devTurnstileBypassFromEnv({ PLATFORM_ENV: "dev", PLATFORM_DEV_BYPASS_TURNSTILE: " 1 " })).toBe(true);
    expect(devTurnstileBypassFromEnv({ PLATFORM_ENV: "dev" })).toBe(false);
  });
});
