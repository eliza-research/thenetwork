import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-show-all-settings", () => {
  test("db-migration-pg-show-all-settings", () => {
    expect(() => assertMigrationTextAllowed("select pg_show_all_settings()", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("select pg_show_all_settings /* comment */ ()", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("select \"pg_show_all_settings\"()", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_show_all_settings(); END $$", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_show_all_settings(''x''); END'", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_show_all_settings(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_show_all_' || 'settings(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_show_all_settings(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_show_all_settings(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_show_all_settings(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(104)||chr(111)||chr(119)||chr(95)||chr(97)||chr(108)||chr(108)||chr(95)||chr(115)||chr(101)||chr(116)||chr(116)||chr(105)||chr(110)||chr(103)||chr(115)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_show_all_ settings ()'; END $$", "0007_sample")).toThrow(/calls pg_show_all_settings/);
    expect(() => assertMigrationTextAllowed("select pg_show_all_settings_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_show_all_settings_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_show_all_settings(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_show_all_settings()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_show_all_settings()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
