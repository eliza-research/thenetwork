import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-write", () => {
  test("db-migration-lo-write", () => {
    expect(() => assertMigrationTextAllowed("select lo_write(0, 'x')", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("select lo_write /* comment */ (0, 'x')", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("select \"lo_write\"(0, 'x')", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_write(0, 'x'); END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_write(''x''); END'", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_write(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'write(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_write(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_write(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_write(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(119)||chr(114)||chr(105)||chr(116)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_write(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_write(0, 'x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_write(0, 'x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call lo_write().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions lo_write() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select lo_write()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform lo_write(0, 'x'); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM lo_write(0, 'x'); END $body$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'lo_write'); END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(%L)', 'lo_write', 'x'); END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %2$s(%1$L)', 'x', 'lo_write'); END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := 'select lo_write(0, ''x'')'; BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := format('select %s()', 'lo_write'); BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select 1; select ' || chr(108) || 'o_write(0, ''x'')'; END $$", "0007_sample")).toThrow(/calls lo_write/);
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'lo_write'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE '%', format('select %s()', 'lo_write'); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'lo_write()'); END $$", "0007_sample")).not.toThrow();
  });
});
