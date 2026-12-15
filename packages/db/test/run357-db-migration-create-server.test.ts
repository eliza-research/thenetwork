import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-server", () => {
  test("db-migration-create-server", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a foreign server"); }
    { expect(source).toContain("migrate"); }
  });
});
