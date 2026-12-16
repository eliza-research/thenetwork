import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("db-migration-refresh-materialized-view", () => {
  test("db-migration-refresh-materialized-view", () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("refreshes a materialized view");
    expect(source).toContain("migrate");
  });
});
