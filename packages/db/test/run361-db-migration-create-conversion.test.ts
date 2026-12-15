import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-conversion", () => {
  test("db-migration-create-conversion", () => {
    expect(migrationCreatesObject("CREATE CONVERSION x", "conversion")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/CONVERSION x", "conversion")).toBe(true);
    expect(migrationCreatesObject("-- create conversion docs\nselect 1;", "conversion")).toBe(false);
    expect(migrationCreatesObject("select 'create conversion';", "conversion")).toBe(false);
  });
});
