import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-aggregate", () => {
  test("db-migration-create-aggregate", () => {
    expect(migrationCreatesObject("CREATE AGGREGATE x", "aggregate")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/AGGREGATE x", "aggregate")).toBe(true);
    expect(migrationCreatesObject("-- create aggregate docs\nselect 1;", "aggregate")).toBe(false);
    expect(migrationCreatesObject("select 'create aggregate';", "aggregate")).toBe(false);
  });
});
