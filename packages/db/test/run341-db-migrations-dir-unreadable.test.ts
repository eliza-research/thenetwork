import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migrations-dir-unreadable", () => {
  test("db-migrations-dir-unreadable", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("migrations directory");
    expect(source).toContain("MIGRATIONS_DIR");
    expect(source).toContain("{ cause: err }");
  });
});
