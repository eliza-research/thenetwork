import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-corepack", () => {
  test("harness-isolated-env-corepack", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    const isolated = source.slice(source.indexOf("function isolatedEnv"), source.indexOf("function isolatedEnv") + 900);
    expect(isolated).toContain('key.startsWith("COREPACK_")');
    expect(isolated).toContain("continue;");
  });
});
