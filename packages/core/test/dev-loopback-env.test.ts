import { describe, expect, test } from "vitest";
import { isDevLoopbackAllowed } from "../src/dev-loopback.ts";

describe("isDevLoopbackAllowed deployed NODE_ENV spellings", () => {
  test.each([
    "production",
    "Production",
    " production ",
    "prod",
    "staging",
    "Stage",
  ])("refuses dev loopback when NODE_ENV=%s", nodeEnv => {
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NODE_ENV: nodeEnv })).toBe(false);
  });

  test("still allows declared dev with a non-deployed NODE_ENV", () => {
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NODE_ENV: "development" })).toBe(true);
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev" })).toBe(true);
  });

  test("still refuses when PLATFORM_ENV is not exactly dev", () => {
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "DEV", NODE_ENV: "development" })).toBe(false);
    expect(isDevLoopbackAllowed({ NODE_ENV: "development" })).toBe(false);
  });
});
