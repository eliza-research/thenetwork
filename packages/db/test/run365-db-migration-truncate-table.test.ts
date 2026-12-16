import { describe, expect, test } from "vitest";
import { migrationTruncatesTable } from "../migrate.ts";

describe("db-migration-truncate-table", () => {
  test("db-migration-truncate-table", () => {
    expect(migrationTruncatesTable("truncate table t")).toBe(true);
    expect(migrationTruncatesTable("create table t (id int); truncate t;")).toBe(true);
    expect(migrationTruncatesTable("create table t (truncate text)")).toBe(false);
    expect(migrationTruncatesTable("-- truncate table t\ncreate table t (id int)")).toBe(false);
    expect(migrationTruncatesTable("insert into t values ('truncate table t')")).toBe(false);
    expect(migrationTruncatesTable("DO $$ BEGIN TRUNCATE TABLE t; END $$;")).toBe(true);
    expect(migrationTruncatesTable("DO $x$ BEGIN TRUNCATE TABLE t; END $x$;")).toBe(true);
    expect(migrationTruncatesTable("insert into t values ('--'); truncate table u;")).toBe(true);
  });
});
