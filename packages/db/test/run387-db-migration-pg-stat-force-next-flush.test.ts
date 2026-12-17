import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-force-next-flush", () => {
  test("db-migration-pg-stat-force-next-flush", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_force_next_flush()", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("select pg_stat_force_next_flush /* comment */ ()", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_force_next_flush\"()", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_force_next_flush(); END $$", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_force_next_flush(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_force_next_flush(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_force_next_' || 'flush(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_force_next_flush(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_force_next_flush(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_force_next_flush(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(116)||chr(97)||chr(116)||chr(95)||chr(102)||chr(111)||chr(114)||chr(99)||chr(101)||chr(95)||chr(110)||chr(101)||chr(120)||chr(116)||chr(95)||chr(102)||chr(108)||chr(117)||chr(115)||chr(104)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_stat_force_next_flush/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_force_next_flush(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_stat_force_next_flush()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_force_next_flush()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
