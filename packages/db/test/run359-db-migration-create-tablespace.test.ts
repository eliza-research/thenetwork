import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-tablespace", () => {
  test("db-migration-create-tablespace", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a tablespace"); }
    { expect(source).toContain("migrate"); }
  });
});
