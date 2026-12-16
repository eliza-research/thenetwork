import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-ls-logdir", () => {
  test("db-migration-pg-ls-logdir", () => {
    expect(() => assertMigrationTextAllowed("select pg_ls_logdir()", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("select pg_ls_logdir /* comment */ ()", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("select \"pg_ls_logdir\"()", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_ls_logdir(); END $$", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_ls_logdir(''x''); END'", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_ls_logdir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_ls_' || 'logdir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_ls_logdir(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_ls_logdir(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("-- select pg_ls_logdir()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_ls_logdir()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_ls_logdir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_logdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_ls_logdir(''x'')')", "0007_sample")).not.toThrow();
  });
});
