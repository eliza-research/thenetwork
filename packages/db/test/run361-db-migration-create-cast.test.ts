import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-cast", () => {
  test("db-migration-create-cast", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a cast"); }
    { expect(source).toContain("migrate"); }
  });
});
