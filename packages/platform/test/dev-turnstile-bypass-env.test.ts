import { describe, expect, test } from "vitest";
import { devTurnstileBypassFromEnv } from "../src/turnstile.ts";

const dev = (value?: string) => ({ PLATFORM_ENV: "dev", PLATFORM_DEV_BYPASS_TURNSTILE: value });
const prod = (value?: string) => ({ PLATFORM_ENV: "production", PLATFORM_DEV_BYPASS_TURNSTILE: value });

describe("devTurnstileBypassFromEnv", () => {
  test("a padded 1 in declared dev is the bypass it names", () => {
    expect(devTurnstileBypassFromEnv(dev("1"))).toBe(true);
    expect(devTurnstileBypassFromEnv(dev(" 1 "))).toBe(true);
  });

  test("false spellings are off everywhere and other values still refuse", () => {
    expect(devTurnstileBypassFromEnv(dev(undefined))).toBe(false);
    expect(devTurnstileBypassFromEnv(dev(""))).toBe(false);
    expect(devTurnstileBypassFromEnv(dev("0"))).toBe(false);
    expect(devTurnstileBypassFromEnv(dev(" FALSE "))).toBe(false);
    expect(devTurnstileBypassFromEnv(prod("false"))).toBe(false);
    expect(() => devTurnstileBypassFromEnv(dev("yes"))).toThrow();
    expect(() => devTurnstileBypassFromEnv(prod(" 1 "))).toThrow();
    expect(() => devTurnstileBypassFromEnv(prod("1"))).toThrow();
  });
});
