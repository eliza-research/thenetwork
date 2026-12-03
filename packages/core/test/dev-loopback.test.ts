import { describe, expect, test } from "vitest";
import { isDevLoopbackAllowed, resolveDevLoopbackUrl } from "../src/dev-loopback.ts";

describe("isDevLoopbackAllowed mixed-environment veto", () => {
  test("allows loopback only for a fully non-deployed dev stack", () => {
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev" })).toBe(true);
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NODE_ENV: "test" })).toBe(true);
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NODE_ENV: "production" })).toBe(false);
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "production" })).toBe(false);
  });

  test("vetoes loopback when any environment is deployed, even with PLATFORM_ENV=dev", () => {
    // A mixed dev/production deployment must fail closed the same way #1350
    // did for NODE_ENV=production alone: loopback URLs carry API keys.
    const deployed = ["production", "prod", "staging", "stage", "Production", " production "];
    for (const value of deployed) {
      expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", MARKETING_ENV: value }), `MARKETING_ENV=${value}`).toBe(false);
      expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NETWORK_ENV: value }), `NETWORK_ENV=${value}`).toBe(false);
      expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NODE_ENV: value }), `NODE_ENV=${value}`).toBe(false);
    }
  });

  test("resolveDevLoopbackUrl falls back to the default under a mixed environment", () => {
    const loopback = "http://127.0.0.1:3000";
    const fallback = "https://api.example.com";
    expect(resolveDevLoopbackUrl(loopback, fallback, { PLATFORM_ENV: "dev" })).toBe(loopback);
    expect(resolveDevLoopbackUrl(loopback, fallback, { PLATFORM_ENV: "dev", MARKETING_ENV: "production" })).toBe(fallback);
    expect(resolveDevLoopbackUrl(loopback, fallback, { PLATFORM_ENV: "dev", NETWORK_ENV: "staging" })).toBe(fallback);
  });
});
