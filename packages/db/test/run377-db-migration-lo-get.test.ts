import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-get", () => {
  test("db-migration-lo-get", () => {
    expect(() => assertMigrationTextAllowed("select lo_get(1)", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("select lo_get /* comment */ (1)", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("select \"lo_get\"(1)", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_get(1); END $$", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_get(''x''); END'", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_get(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'get(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_get(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_get(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_get(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(103)||chr(101)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_get/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_get(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_get(1)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_get(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
