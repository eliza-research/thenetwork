import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-checkfilenames-numbered-nonsql", () => {
  test("db-checkfilenames-numbered-nonsql", () => {
    { const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("checkMigrationFileNames"); }
    { expect(source).toContain("migrations"); }
  });
});
