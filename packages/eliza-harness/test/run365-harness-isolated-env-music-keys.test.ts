import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-music-keys", () => {
  test("harness-isolated-env-music-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SPOTIFY_CLIENT_SECRET");
    expect(source).toContain("isolatedEnv");
  });
});
