import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-social-posting-keys", () => {
  test("harness-isolated-env-social-posting-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("BUFFER_ACCESS_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
