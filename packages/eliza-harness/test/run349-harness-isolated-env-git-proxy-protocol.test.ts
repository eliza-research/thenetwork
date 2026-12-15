import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-git-proxy-protocol", () => {
  test("harness-isolated-env-git-proxy-protocol", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GIT_PROXY_COMMAND"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
