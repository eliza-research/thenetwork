import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-transform", () => {
  test("db-migration-create-transform", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a transform"); }
    { expect(source).toContain("migrate"); }
  });
});
