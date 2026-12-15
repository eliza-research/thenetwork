import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-transform", () => {
  test("db-migration-create-transform", () => {
    expect(migrationCreatesObject("CREATE TRANSFORM x", "transform")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/TRANSFORM x", "transform")).toBe(true);
    expect(migrationCreatesObject("-- create transform docs\nselect 1;", "transform")).toBe(false);
    expect(migrationCreatesObject("select 'create transform';", "transform")).toBe(false);
  });
});
