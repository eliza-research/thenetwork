import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-reset-single-function-counters", () => {
  test("db-migration-pg-stat-reset-single-function-counters", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_single_function_counters(1)", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("select pg_stat_reset_single_function_counters /* comment */ (1)", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_reset_single_function_counters\"(1)", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_reset_single_function_counters(1); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_reset_single_function_counters(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_single_function_counters(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_reset_single_function_' || 'counters(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_reset_single_function_counters(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_reset_single_function_counters(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_reset_single_function_counters(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(116)||chr(97)||chr(116)||chr(95)||chr(114)||chr(101)||chr(115)||chr(101)||chr(116)||chr(95)||chr(115)||chr(105)||chr(110)||chr(103)||chr(108)||chr(101)||chr(95)||chr(102)||chr(117)||chr(110)||chr(99)||chr(116)||chr(105)||chr(111)||chr(110)||chr(95)||chr(99)||chr(111)||chr(117)||chr(110)||chr(116)||chr(101)||chr(114)||chr(115)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_stat_reset_single_function_counters/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_reset_single_function_counters(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_stat_reset_single_function_counters(1)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_reset_single_function_counters(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
