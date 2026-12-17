import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stop-backup", () => {
  test("db-migration-pg-stop-backup", () => {
    expect(() => assertMigrationTextAllowed("select pg_stop_backup()", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("select pg_stop_backup /* comment */ ()", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("select \"pg_stop_backup\"()", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stop_backup(); END $$", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stop_backup(''x''); END'", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stop_backup(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stop_' || 'backup(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stop_backup(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stop_backup(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stop_backup(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(116)||chr(111)||chr(112)||chr(95)||chr(98)||chr(97)||chr(99)||chr(107)||chr(117)||chr(112)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_stop_backup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stop_backup(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_stop_backup()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stop_backup()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
