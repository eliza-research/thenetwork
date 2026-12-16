import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-try-advisory-lock", () => {
  test("db-migration-pg-try-advisory-lock", () => {
    expect(() => assertMigrationTextAllowed("select pg_try_advisory_lock(1)", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("select pg_try_advisory_lock /* comment */ (1)", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("select \"pg_try_advisory_lock\"(1)", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_try_advisory_lock(1); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_try_advisory_lock(''x''); END'", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_try_advisory_lock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_try_advisory_' || 'lock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_try_advisory_lock(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_try_advisory_lock(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_try_advisory_lock(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(116)||chr(114)||chr(121)||chr(95)||chr(97)||chr(100)||chr(118)||chr(105)||chr(115)||chr(111)||chr(114)||chr(121)||chr(95)||chr(108)||chr(111)||chr(99)||chr(107)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_try_advisory_lock(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_try_advisory_lock(1)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_try_advisory_lock(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call pg_try_advisory_lock().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions pg_try_advisory_lock() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select pg_try_advisory_lock()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform pg_try_advisory_lock(1); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM pg_try_advisory_lock(1); END $body$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_try_advisory_lock'); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(%L)', 'pg_try_advisory_lock', 'x'); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %2$s(%1$L)', 'x', 'pg_try_advisory_lock'); END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := 'select pg_try_advisory_lock(1)'; BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := format('select %s()', 'pg_try_advisory_lock'); BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select 1; select ' || chr(112) || 'g_try_advisory_lock(1)'; END $$", "0007_sample")).toThrow(/calls pg_try_advisory_lock/);
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_try_advisory_lock'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE '%', format('select %s()', 'pg_try_advisory_lock'); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_try_advisory_lock()'); END $$", "0007_sample")).not.toThrow();
  });
});
