import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-git-trace", () => {
  test("harness-isolated-env-git-trace", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("GIT_TRACE");
    expect(source).toContain("isolatedEnv");
    expect(source).toContain("GIT_CURL_VERBOSE");
  });
});
