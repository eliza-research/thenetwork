import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-from-bytea", () => {
  test("db-migration-lo-from-bytea", () => {
    expect(() => assertMigrationTextAllowed("select lo_from_bytea(0, 'x')", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("select lo_from_bytea /* comment */ (0, 'x')", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("select \"lo_from_bytea\"(0, 'x')", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_from_bytea(0, 'x'); END $$", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_from_bytea(''x''); END'", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_from_bytea(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_from_' || 'bytea(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_from_bytea(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_from_bytea(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("-- select lo_from_bytea(0, 'x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_from_bytea(0, 'x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_from_bytea(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_from_bytea/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_from_bytea(''x'')')", "0007_sample")).not.toThrow();
  });
});
