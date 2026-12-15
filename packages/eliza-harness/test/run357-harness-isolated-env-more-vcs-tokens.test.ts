import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-more-vcs-tokens", () => {
  test("harness-isolated-env-more-vcs-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GITEA_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
