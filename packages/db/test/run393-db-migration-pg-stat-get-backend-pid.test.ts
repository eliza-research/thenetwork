import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-get-backend-pid", () => {
  test("db-migration-pg-stat-get-backend-pid", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_get_backend_pid(1)", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("select pg_stat_get_backend_pid /* comment */ (1)", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_get_backend_pid\"(1)", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_get_backend_pid(1); END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_get_backend_pid(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_get_backend_pid(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_get_backend_' || 'pid(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_get_backend_pid(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_get_backend_pid(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_get_backend_pid(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(116)||chr(97)||chr(116)||chr(95)||chr(103)||chr(101)||chr(116)||chr(95)||chr(98)||chr(97)||chr(99)||chr(107)||chr(101)||chr(110)||chr(100)||chr(95)||chr(112)||chr(105)||chr(100)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_get_backend_ pid (1)'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("select pg_stat_get_backend_pid_extra(1)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_get_backend_pid_extra(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_get_backend_pid(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_stat_get_backend_pid(1)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_get_backend_pid(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_stat_get_backend_pid'); END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_stat_get_backend_pid'); END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_stat_get_backend_pid()'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_stat_get_backend_pid\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_stat_get_backend_pid()'); END $$", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_stat_get_backend_pid(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_stat_get_backend_pid/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_stat_get_backend_pid()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_stat_get_backend_pid()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_stat_get_backend_pid()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_stat_get_backend_pid'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_stat_get_backend_pid()'); END $$", "0007_sample")).not.toThrow();
  });
});
