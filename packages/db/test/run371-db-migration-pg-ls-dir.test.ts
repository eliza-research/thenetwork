import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-ls-dir", () => {
  test("db-migration-pg-ls-dir", () => {
    expect(() => assertMigrationTextAllowed("select pg_ls_dir('.')", "0007_sample")).toThrow(/calls pg_ls_dir/);
    expect(() => assertMigrationTextAllowed("select pg_ls_dir /* comment */ ('.')", "0007_sample")).toThrow(/calls pg_ls_dir/);
    expect(() => assertMigrationTextAllowed("-- select pg_ls_dir('.')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_ls_dir('.')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_ls_dir\"('/tmp/x')", "0007_sample")).toThrow(/calls pg_ls_dir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_ls_dir('/tmp/x'); END $$", "0007_sample")).toThrow(/calls pg_ls_dir/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_ls_dir('/tmp/x'); END'", "0007_sample")).toThrow(/calls pg_ls_dir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
