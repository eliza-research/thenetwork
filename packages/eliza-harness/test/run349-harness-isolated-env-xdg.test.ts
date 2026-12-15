import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-xdg", () => {
  test("harness-isolated-env-xdg", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("XDG_CONFIG_HOME"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
