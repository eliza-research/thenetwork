import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-git-ssl", () => {
  test("harness-isolated-env-git-ssl", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GIT_SSL_NO_VERIFY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
