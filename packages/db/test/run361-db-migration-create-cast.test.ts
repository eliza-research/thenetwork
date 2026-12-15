import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-cast", () => {
  test("db-migration-create-cast", () => {
    expect(migrationCreatesObject("CREATE CAST x", "cast")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/CAST x", "cast")).toBe(true);
    expect(migrationCreatesObject("-- create cast docs\nselect 1;", "cast")).toBe(false);
    expect(migrationCreatesObject("select 'create cast';", "cast")).toBe(false);
  });
});
