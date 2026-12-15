import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-build-cache-settings", () => {
  test("harness-isolated-env-build-cache-settings", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("BAZEL_REMOTE_CACHE_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
