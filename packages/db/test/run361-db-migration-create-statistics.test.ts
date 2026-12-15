import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-statistics", () => {
  test("db-migration-create-statistics", () => {
    expect(migrationCreatesObject("CREATE STATISTICS x", "statistics")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/STATISTICS x", "statistics")).toBe(true);
    expect(migrationCreatesObject("-- create statistics docs\nselect 1;", "statistics")).toBe(false);
    expect(migrationCreatesObject("select 'create statistics';", "statistics")).toBe(false);
  });
});
