import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-foreign-data-wrapper", () => {
  test("db-migration-create-foreign-data-wrapper", () => {
    expect(migrationCreatesObject("CREATE FOREIGN DATA WRAPPER x", "foreign data wrapper")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/FOREIGN DATA WRAPPER x", "foreign data wrapper")).toBe(true);
    expect(migrationCreatesObject("-- create foreign data wrapper docs\nselect 1;", "foreign data wrapper")).toBe(false);
    expect(migrationCreatesObject("select 'create foreign data wrapper';", "foreign data wrapper")).toBe(false);
  });
});
