import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-database-urls", () => {
  test("harness-isolated-env-database-urls", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("DATABASE_URL"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
