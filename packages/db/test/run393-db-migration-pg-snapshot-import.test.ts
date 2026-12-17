import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-snapshot-import", () => {
  test("db-migration-pg-snapshot-import", () => {
    expect(() => assertMigrationTextAllowed("select pg_snapshot_import('00000003-0000001A-1')", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("select pg_snapshot_import /* comment */ ('00000003-0000001A-1')", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("select \"pg_snapshot_import\"('00000003-0000001A-1')", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_snapshot_import('00000003-0000001A-1'); END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_snapshot_import(''x''); END'", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_snapshot_import(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_snapshot_' || 'import(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_snapshot_import(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_snapshot_import(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_snapshot_import(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(110)||chr(97)||chr(112)||chr(115)||chr(104)||chr(111)||chr(116)||chr(95)||chr(105)||chr(109)||chr(112)||chr(111)||chr(114)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_snapshot_ import ('00000003-0000001A-1')'; END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("select pg_snapshot_import_extra('00000003-0000001A-1')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_snapshot_import_extra('00000003-0000001A-1')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_snapshot_import(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_snapshot_import('00000003-0000001A-1')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_snapshot_import('00000003-0000001A-1')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_snapshot_import'); END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_snapshot_import'); END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_snapshot_import()'; END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_snapshot_import\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_snapshot_import()'); END $$", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_snapshot_import(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_snapshot_import/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_snapshot_import()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_snapshot_import()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_snapshot_import()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_snapshot_import'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_snapshot_import()'); END $$", "0007_sample")).not.toThrow();
  });
});
