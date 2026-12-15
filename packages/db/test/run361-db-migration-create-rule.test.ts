import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-rule", () => {
  test("db-migration-create-rule", () => {
    expect(migrationCreatesObject("CREATE RULE x", "rule")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/RULE x", "rule")).toBe(true);
    expect(migrationCreatesObject("-- create rule docs\nselect 1;", "rule")).toBe(false);
    expect(migrationCreatesObject("select 'create rule';", "rule")).toBe(false);
  });
});
