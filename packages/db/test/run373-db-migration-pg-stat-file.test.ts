import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-file", () => {
  test("db-migration-pg-stat-file", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_file('x')", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("select pg_stat_file /* comment */ ('x')", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_file\"('x')", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_file('x'); END $$", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_stat_file('x'); END'", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("-- select pg_stat_file('x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_file('x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_file(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_file(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_' || 'file(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_file/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_file(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_file/);
  });
});
