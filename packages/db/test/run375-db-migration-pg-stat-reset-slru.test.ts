import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-reset-slru", () => {
  test("db-migration-pg-stat-reset-slru", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_slru('x')", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_slru /* comment */ ('x')", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_reset_slru\"('x')", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_reset_slru('x'); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_reset_slru(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_slru(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_' || 'slru(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_reset_slru(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_reset_slru(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("-- select pg_stat_reset_slru('x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_reset_slru('x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_reset_slru(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_slru/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_reset_slru(''x'')')", "0007_sample")).not.toThrow();
  });
});
