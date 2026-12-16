import { describe, expect, test } from "vitest";
import { migrationTruncatesTable } from "../migrate.ts";

describe("db-migration-truncate-table", () => {
  test("db-migration-truncate-table", () => {
    expect(migrationTruncatesTable("truncate table t")).toBe(true);
    expect(migrationTruncatesTable("create table t (id int); truncate t;")).toBe(true);
    expect(migrationTruncatesTable("create table t (truncate text)")).toBe(false);
    expect(migrationTruncatesTable("-- truncate table t\ncreate table t (id int)")).toBe(false);
    expect(migrationTruncatesTable("insert into t values ('truncate table t')")).toBe(false);
  });
});
