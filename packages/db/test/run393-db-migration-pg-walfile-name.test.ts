import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-walfile-name", () => {
  test("db-migration-pg-walfile-name", () => {
    expect(() => assertMigrationTextAllowed("select pg_walfile_name('0/3000000')", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("select pg_walfile_name /* comment */ ('0/3000000')", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("select \"pg_walfile_name\"('0/3000000')", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_walfile_name('0/3000000'); END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_walfile_name(''x''); END'", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_walfile_name(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_walfile_' || 'name(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_walfile_name(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_walfile_name(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_walfile_name(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(119)||chr(97)||chr(108)||chr(102)||chr(105)||chr(108)||chr(101)||chr(95)||chr(110)||chr(97)||chr(109)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_walfile_ name ('0/3000000')'; END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("select pg_walfile_name_extra('0/3000000')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_walfile_name_extra('0/3000000')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_walfile_name(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_walfile_name('0/3000000')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_walfile_name('0/3000000')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_walfile_name'); END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_walfile_name'); END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_walfile_name()'; END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_walfile_name\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_walfile_name()'); END $$", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_walfile_name(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_walfile_name/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_walfile_name()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_walfile_name()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_walfile_name()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_walfile_name'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_walfile_name()'); END $$", "0007_sample")).not.toThrow();
  });
});
