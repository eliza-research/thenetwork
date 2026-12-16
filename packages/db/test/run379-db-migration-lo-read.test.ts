import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-read", () => {
  test("db-migration-lo-read", () => {
    expect(() => assertMigrationTextAllowed("select lo_read(0, 1024)", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("select lo_read /* comment */ (0, 1024)", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("select \"lo_read\"(0, 1024)", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_read(0, 1024); END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_read(''x''); END'", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_read(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'read(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_read(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_read(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_read(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(114)||chr(101)||chr(97)||chr(100)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_read(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_read(0, 1024)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_read(0, 1024)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call lo_read().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions lo_read() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select lo_read()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform lo_read(0, 1024); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM lo_read(0, 1024); END $body$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'lo_read'); END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(%L)', 'lo_read', 'x'); END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %2$s(%1$L)', 'x', 'lo_read'); END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := 'select lo_read(0, 1024)'; BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := format('select %s()', 'lo_read'); BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select 1; select ' || chr(108) || 'o_read(0, 1024)'; END $$", "0007_sample")).toThrow(/calls lo_read/);
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'lo_read'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE '%', format('select %s()', 'lo_read'); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'lo_read()'); END $$", "0007_sample")).not.toThrow();
  });
});
