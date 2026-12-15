import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-access-method", () => {
  test("db-migration-create-access-method", () => {
    expect(migrationCreatesObject("CREATE ACCESS METHOD x", "access method")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/ACCESS METHOD x", "access method")).toBe(true);
    expect(migrationCreatesObject("-- create access method docs\nselect 1;", "access method")).toBe(false);
    expect(migrationCreatesObject("select 'create access method';", "access method")).toBe(false);
  });
});
