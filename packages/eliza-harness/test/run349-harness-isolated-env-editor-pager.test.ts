import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-editor-pager", () => {
  test("harness-isolated-env-editor-pager", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GIT_EDITOR"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
