import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-try-advisory-xact-lock-shared", () => {
  test("db-migration-pg-try-advisory-xact-lock-shared", () => {
    expect(() => assertMigrationTextAllowed("select pg_try_advisory_xact_lock_shared(1)", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("select pg_try_advisory_xact_lock_shared /* comment */ (1)", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("select \"pg_try_advisory_xact_lock_shared\"(1)", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_try_advisory_xact_lock_shared(1); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_try_advisory_xact_lock_shared(''x''); END'", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_try_advisory_xact_lock_shared(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_try_advisory_xact_lock_' || 'shared(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_try_advisory_xact_lock_shared(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_try_advisory_xact_lock_shared(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_try_advisory_xact_lock_shared(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(116)||chr(114)||chr(121)||chr(95)||chr(97)||chr(100)||chr(118)||chr(105)||chr(115)||chr(111)||chr(114)||chr(121)||chr(95)||chr(120)||chr(97)||chr(99)||chr(116)||chr(95)||chr(108)||chr(111)||chr(99)||chr(107)||chr(95)||chr(115)||chr(104)||chr(97)||chr(114)||chr(101)||chr(100)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_xact_lock_shared/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_try_advisory_xact_lock_shared(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_try_advisory_xact_lock_shared(1)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_try_advisory_xact_lock_shared(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
