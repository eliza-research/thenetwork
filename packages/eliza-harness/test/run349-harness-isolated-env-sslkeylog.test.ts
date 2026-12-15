import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-sslkeylog", () => {
  test("harness-isolated-env-sslkeylog", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SSLKEYLOGFILE"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
