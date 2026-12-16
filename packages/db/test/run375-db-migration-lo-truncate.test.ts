import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-truncate", () => {
  test("db-migration-lo-truncate", () => {
    expect(() => assertMigrationTextAllowed("select lo_truncate(1, 0)", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("select lo_truncate /* comment */ (1, 0)", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("select \"lo_truncate\"(1, 0)", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_truncate(1, 0); END $$", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_truncate(''x''); END'", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_truncate(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'truncate(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_truncate(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_truncate(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("-- select lo_truncate(1, 0)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_truncate(1, 0)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_truncate(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_truncate/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_truncate(''x'')')", "0007_sample")).not.toThrow();
  });
});
