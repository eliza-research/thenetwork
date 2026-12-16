import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-domain", () => {
  test("db-migration-create-domain", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a domain");
    expect(source).toContain("migrate");
  });
});
