import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-advisory-unlock", () => {
  test("db-migration-pg-advisory-unlock", () => {
    expect(() => assertMigrationTextAllowed("select pg_advisory_unlock(42)", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("select pg_advisory_unlock /* comment */ (42)", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("select \"pg_advisory_unlock\"(42)", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_advisory_unlock(42); END $$", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_advisory_unlock(''x''); END'", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_advisory_unlock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_advisory_' || 'unlock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_advisory_unlock(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_advisory_unlock(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("-- select pg_advisory_unlock(42)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_advisory_unlock(42)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_advisory_unlock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_advisory_unlock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_advisory_unlock(''x'')')", "0007_sample")).not.toThrow();
  });
});
