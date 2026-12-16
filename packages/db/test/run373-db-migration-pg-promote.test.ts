import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-promote", () => {
  test("db-migration-pg-promote", () => {
    expect(() => assertMigrationTextAllowed("select pg_promote()", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("select pg_promote /* comment */ ()", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("select \"pg_promote\"()", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_promote(); END $$", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_promote(); END'", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("-- select pg_promote()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_promote()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_promote(''x''); END'", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_promote(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_' || 'promote(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_promote/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_promote(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_promote/);
  });
});
