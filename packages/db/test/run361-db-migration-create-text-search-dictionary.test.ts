import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-text-search-dictionary", () => {
  test("db-migration-create-text-search-dictionary", () => {
    expect(migrationCreatesObject("CREATE TEXT SEARCH DICTIONARY x", "text search dictionary")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/TEXT SEARCH DICTIONARY x", "text search dictionary")).toBe(true);
    expect(migrationCreatesObject("-- create text search dictionary docs\nselect 1;", "text search dictionary")).toBe(false);
    expect(migrationCreatesObject("select 'create text search dictionary';", "text search dictionary")).toBe(false);
  });
});
