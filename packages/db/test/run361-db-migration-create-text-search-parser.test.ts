import { describe, expect, test } from "vitest";
import { migrationCreatesObject } from "../migrate.ts";

describe("db-migration-create-text-search-parser", () => {
  test("db-migration-create-text-search-parser", () => {
    expect(migrationCreatesObject("CREATE TEXT SEARCH PARSER x", "text search parser")).toBe(true);
    expect(migrationCreatesObject("CREATE/**/TEXT SEARCH PARSER x", "text search parser")).toBe(true);
    expect(migrationCreatesObject("-- create text search parser docs\nselect 1;", "text search parser")).toBe(false);
    expect(migrationCreatesObject("select 'create text search parser';", "text search parser")).toBe(false);
  });
});
