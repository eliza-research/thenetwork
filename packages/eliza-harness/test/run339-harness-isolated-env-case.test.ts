import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-case", () => {
  test("harness-isolated-env-case", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("plainKey.startsWith(\"npm_config_\")");
    expect(source).toContain("isolatedEnv");
    expect(source).toContain("npm_execpath"); expect(source).toContain("npm_node_execpath"); expect(source).toContain("npm_command");
  });
});
