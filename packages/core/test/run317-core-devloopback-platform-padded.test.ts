import { describe, expect, test } from "vitest";
import { isDevLoopbackAllowed } from "../src/dev-loopback.ts";

describe("core-devloopback-platform-padded", () => {
  test("core-devloopback-platform-padded", () => {
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: " dev " })).toBe(true);
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "DEV" })).toBe(true);
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: " dev ", NODE_ENV: "production" })).toBe(false);
  });
});
