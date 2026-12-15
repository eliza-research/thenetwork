import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-maven-gradle", () => {
  test("harness-isolated-env-maven-gradle", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("MAVEN_OPTS"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
