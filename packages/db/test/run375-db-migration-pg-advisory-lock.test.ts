import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-advisory-lock", () => {
  test("db-migration-pg-advisory-lock", () => {
    expect(() => assertMigrationTextAllowed("select pg_advisory_lock(42)", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("select pg_advisory_lock /* comment */ (42)", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("select \"pg_advisory_lock\"(42)", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_advisory_lock(42); END $$", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_advisory_lock(''x''); END'", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_advisory_lock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_advisory_' || 'lock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_advisory_lock(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_advisory_lock(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("-- select pg_advisory_lock(42)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_advisory_lock(42)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_advisory_lock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_advisory_lock(''x'')')", "0007_sample")).not.toThrow();
  });
});
