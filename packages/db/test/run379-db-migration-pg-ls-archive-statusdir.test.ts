import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-ls-archive-statusdir", () => {
  test("db-migration-pg-ls-archive-statusdir", () => {
    expect(() => assertMigrationTextAllowed("select pg_ls_archive_statusdir()", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("select pg_ls_archive_statusdir /* comment */ ()", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("select \"pg_ls_archive_statusdir\"()", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_ls_archive_statusdir(); END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_ls_archive_statusdir(''x''); END'", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_ls_archive_statusdir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_ls_archive_' || 'statusdir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_ls_archive_statusdir(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_ls_archive_statusdir(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_ls_archive_statusdir(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(108)||chr(115)||chr(95)||chr(97)||chr(114)||chr(99)||chr(104)||chr(105)||chr(118)||chr(101)||chr(95)||chr(115)||chr(116)||chr(97)||chr(116)||chr(117)||chr(115)||chr(100)||chr(105)||chr(114)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_ls_archive_statusdir(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_ls_archive_statusdir()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_ls_archive_statusdir()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call pg_ls_archive_statusdir().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions pg_ls_archive_statusdir() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select pg_ls_archive_statusdir()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform pg_ls_archive_statusdir(); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM pg_ls_archive_statusdir(); END $body$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_ls_archive_statusdir'); END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(%L)', 'pg_ls_archive_statusdir', 'x'); END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %2$s(%1$L)', 'x', 'pg_ls_archive_statusdir'); END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := 'select pg_ls_archive_statusdir()'; BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := format('select %s()', 'pg_ls_archive_statusdir'); BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select 1; select ' || chr(112) || 'g_ls_archive_statusdir()'; END $$", "0007_sample")).toThrow(/calls pg_ls_archive_statusdir/);
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_ls_archive_statusdir'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE '%', format('select %s()', 'pg_ls_archive_statusdir'); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_ls_archive_statusdir()'); END $$", "0007_sample")).not.toThrow();
  });
});
