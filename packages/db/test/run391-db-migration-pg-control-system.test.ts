import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-control-system", () => {
  test("db-migration-pg-control-system", () => {
    expect(() => assertMigrationTextAllowed("select pg_control_system()", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("select pg_control_system /* comment */ ()", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("select \"pg_control_system\"()", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_control_system(); END $$", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_control_system(''x''); END'", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_control_system(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_control_' || 'system(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_control_system(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_control_system(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_control_system(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(99)||chr(111)||chr(110)||chr(116)||chr(114)||chr(111)||chr(108)||chr(95)||chr(115)||chr(121)||chr(115)||chr(116)||chr(101)||chr(109)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_control_ system ()'; END $$", "0007_sample")).toThrow(/calls pg_control_system/);
    expect(() => assertMigrationTextAllowed("select pg_control_system_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_control_system_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_control_system(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_control_system()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_control_system()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
