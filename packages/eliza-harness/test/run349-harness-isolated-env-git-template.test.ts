import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-git-template", () => {
  test("harness-isolated-env-git-template", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GIT_TEMPLATE_DIR"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
