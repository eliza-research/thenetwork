import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-conf-load-time", () => {
  test("db-migration-pg-conf-load-time", () => {
    expect(() => assertMigrationTextAllowed("select pg_conf_load_time()", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("select pg_conf_load_time /* comment */ ()", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("select \"pg_conf_load_time\"()", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_conf_load_time(); END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_conf_load_time(''x''); END'", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_conf_load_time(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_conf_load_' || 'time(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_conf_load_time(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_conf_load_time(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_conf_load_time(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(99)||chr(111)||chr(110)||chr(102)||chr(95)||chr(108)||chr(111)||chr(97)||chr(100)||chr(95)||chr(116)||chr(105)||chr(109)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_conf_load_ time ()'; END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("select pg_conf_load_time_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_conf_load_time_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_conf_load_time(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_conf_load_time()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_conf_load_time()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_conf_load_time'); END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_conf_load_time'); END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_conf_load_time()'; END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_conf_load_time\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_conf_load_time()'); END $$", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_conf_load_time(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_conf_load_time/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_conf_load_time()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_conf_load_time()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_conf_load_time()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_conf_load_time'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_conf_load_time()'); END $$", "0007_sample")).not.toThrow();
  });
});
