import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-user-mapping", () => {
  test("db-migration-create-user-mapping", () => {
    expect(migrationCreatesObject("CREATE USER MAPPING x", "user mapping")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/USER MAPPING x", "user mapping")).toBe(true);
    expect(migrationCreatesObject("-- create user mapping docs\nselect 1;", "user mapping")).toBe(false);
    expect(migrationCreatesObject("select 'create user mapping';", "user mapping")).toBe(false);
  });
});
