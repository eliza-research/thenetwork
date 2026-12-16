import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-put", () => {
  test("db-migration-lo-put", () => {
    expect(() => assertMigrationTextAllowed("select lo_put(1, 0, 'x')", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("select lo_put /* comment */ (1, 0, 'x')", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("select \"lo_put\"(1, 0, 'x')", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_put(1, 0, 'x'); END $$", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM lo_put(1, 0, 'x'); END'", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("-- select lo_put(1, 0, 'x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_put(1, 0, 'x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_put(''x''); END'", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_put(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'put(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_put/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_put(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_put/);
  });
});
