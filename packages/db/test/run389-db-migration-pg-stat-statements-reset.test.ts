import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-statements-reset", () => {
  test("db-migration-pg-stat-statements-reset", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_statements_reset()", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("select pg_stat_statements_reset /* comment */ ()", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_statements_reset\"()", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_statements_reset(); END $$", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_statements_reset(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_statements_reset(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_statements_' || 'reset(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_statements_reset(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_statements_reset(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_statements_reset(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(116)||chr(97)||chr(116)||chr(95)||chr(115)||chr(116)||chr(97)||chr(116)||chr(101)||chr(109)||chr(101)||chr(110)||chr(116)||chr(115)||chr(95)||chr(114)||chr(101)||chr(115)||chr(101)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
    expect(() => assertMigrationTextAllowed("select pg_stat_statements_reset_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_statements_reset_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_statements_reset(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_stat_statements_reset()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_statements_reset()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_statements_ reset(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_statements_reset/);
  });
});
