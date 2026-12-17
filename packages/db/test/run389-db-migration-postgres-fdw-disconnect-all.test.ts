import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-postgres-fdw-disconnect-all", () => {
  test("db-migration-postgres-fdw-disconnect-all", () => {
    expect(() => assertMigrationTextAllowed("select postgres_fdw_disconnect_all()", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("select postgres_fdw_disconnect_all /* comment */ ()", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("select \"postgres_fdw_disconnect_all\"()", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM postgres_fdw_disconnect_all(); END $$", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM postgres_fdw_disconnect_all(''x''); END'", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select postgres_fdw_disconnect_all(''x'')'; END $$", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select postgres_fdw_disconnect_' || 'all(''x'')'; END $$", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select postgres_fdw_disconnect_all(''x'')'); END $$", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform postgres_fdw_disconnect_all(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'ostgres_fdw_disconnect_all(''x'')'; END $$", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(111)||chr(115)||chr(116)||chr(103)||chr(114)||chr(101)||chr(115)||chr(95)||chr(102)||chr(100)||chr(119)||chr(95)||chr(100)||chr(105)||chr(115)||chr(99)||chr(111)||chr(110)||chr(110)||chr(101)||chr(99)||chr(116)||chr(95)||chr(97)||chr(108)||chr(108)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
    expect(() => assertMigrationTextAllowed("select postgres_fdw_disconnect_all_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select postgres_fdw_disconnect_all_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'ostgres_fdw_disconnect_all(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select postgres_fdw_disconnect_all()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select postgres_fdw_disconnect_all()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select postgres_fdw_disconnect_ all(''x'')'; END $$", "0007_sample")).toThrow(/calls postgres_fdw_disconnect_all/);
  });
});
