import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-translation-keys", () => {
  test("harness-isolated-env-translation-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("DEEPL_AUTH_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
