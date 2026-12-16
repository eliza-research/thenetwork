import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-video-keys", () => {
  test("harness-isolated-env-video-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("VIMEO_ACCESS_TOKEN");
    expect(source).toContain("isolatedEnv");
  });
});
