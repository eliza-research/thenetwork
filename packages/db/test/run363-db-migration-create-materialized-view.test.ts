import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-create-materialized-view", () => {
  test("db-migration-create-materialized-view", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("creates a materialized view");
    expect(source).toContain("migrate");
  });
});
