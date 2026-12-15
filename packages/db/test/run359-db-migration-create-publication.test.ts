import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-publication", () => {
  test("db-migration-create-publication", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a publication"); }
    { expect(source).toContain("migrate"); }
  });
});
