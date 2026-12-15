import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-java-settings", () => {
  test("harness-isolated-env-java-settings", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("JAVA_HOME"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
