import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-ls-waldir", () => {
  test("db-migration-pg-ls-waldir", () => {
    expect(() => assertMigrationTextAllowed("select pg_ls_waldir()", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("select pg_ls_waldir /* comment */ ()", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("select \"pg_ls_waldir\"()", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_ls_waldir(); END $$", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_ls_waldir(''x''); END'", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_ls_waldir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_ls_' || 'waldir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_ls_waldir(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_ls_waldir(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("-- select pg_ls_waldir()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_ls_waldir()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_ls_waldir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_waldir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_ls_waldir(''x'')')", "0007_sample")).not.toThrow();
  });
});
