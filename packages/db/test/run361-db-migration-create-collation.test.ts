import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-collation", () => {
  test("db-migration-create-collation", () => {
    expect(migrationCreatesObject("CREATE COLLATION x", "collation")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/COLLATION x", "collation")).toBe(true);
    expect(migrationCreatesObject("-- create collation docs\nselect 1;", "collation")).toBe(false);
    expect(migrationCreatesObject("select 'create collation';", "collation")).toBe(false);
  });
});
