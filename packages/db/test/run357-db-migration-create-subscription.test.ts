import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-subscription", () => {
  test("db-migration-create-subscription", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a subscription"); }
    { expect(source).toContain("migrate"); }
  });
});
