import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-export-snapshot", () => {
  test("db-migration-pg-export-snapshot", () => {
    expect(() => assertMigrationTextAllowed("select pg_export_snapshot()", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("select pg_export_snapshot /* comment */ ()", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("select \"pg_export_snapshot\"()", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_export_snapshot(); END $$", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_export_snapshot(''x''); END'", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_export_snapshot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_export_' || 'snapshot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_export_snapshot(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_export_snapshot(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("-- select pg_export_snapshot()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_export_snapshot()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_export_snapshot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_export_snapshot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_export_snapshot(''x'')')", "0007_sample")).not.toThrow();
  });
});
