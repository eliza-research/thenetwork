import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-get-raw-page", () => {
  test("db-migration-get-raw-page", () => {
    expect(() => assertMigrationTextAllowed("select get_raw_page('t', 0)", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("select get_raw_page /* comment */ ('t', 0)", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("select \"get_raw_page\"('t', 0)", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM get_raw_page('t', 0); END $$", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM get_raw_page(''x''); END'", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select get_raw_page(''x'')'; END $$", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select get_raw_' || 'page(''x'')'; END $$", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select get_raw_page(''x'')'); END $$", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform get_raw_page(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(103) || 'et_raw_page(''x'')'; END $$", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(103)||chr(101)||chr(116)||chr(95)||chr(114)||chr(97)||chr(119)||chr(95)||chr(112)||chr(97)||chr(103)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls get_raw_page/);
    expect(() => assertMigrationTextAllowed("select get_raw_page_extra('t', 0)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select get_raw_page_extra('t', 0)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(103) || 'et_raw_page(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select get_raw_page('t', 0)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select get_raw_page('t', 0)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select get_raw_ page(''x'')'; END $$", "0007_sample")).toThrow(/calls get_raw_page/);
  });
});
