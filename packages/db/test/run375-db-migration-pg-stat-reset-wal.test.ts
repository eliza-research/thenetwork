import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-reset-wal", () => {
  test("db-migration-pg-stat-reset-wal", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_wal()", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_wal /* comment */ ()", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_reset_wal\"()", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_reset_wal(); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_reset_wal(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_wal(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_' || 'wal(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_reset_wal(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_reset_wal(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("-- select pg_stat_reset_wal()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_reset_wal()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_reset_wal(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_wal/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_reset_wal(''x'')')", "0007_sample")).not.toThrow();
  });
});
