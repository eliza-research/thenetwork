import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-operator", () => {
  test("db-migration-create-operator", () => {
    expect(migrationCreatesObject("CREATE OPERATOR x", "operator")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/OPERATOR x", "operator")).toBe(true);
    expect(migrationCreatesObject("-- create operator docs\nselect 1;", "operator")).toBe(false);
    expect(migrationCreatesObject("select 'create operator';", "operator")).toBe(false);
  });
});
