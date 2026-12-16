import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-open", () => {
  test("db-migration-lo-open", () => {
    expect(() => assertMigrationTextAllowed("select lo_open(1, 262144)", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("select lo_open /* comment */ (1, 262144)", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("select \"lo_open\"(1, 262144)", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_open(1, 262144); END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_open(''x''); END'", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_open(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'open(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_open(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_open(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_open(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(111)||chr(112)||chr(101)||chr(110)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_open(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_open(1, 262144)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_open(1, 262144)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call lo_open().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions lo_open() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select lo_open()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform lo_open(1, 262144); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM lo_open(1, 262144); END $body$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'lo_open'); END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(%L)', 'lo_open', 'x'); END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %2$s(%1$L)', 'x', 'lo_open'); END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := 'select lo_open(1, 262144)'; BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := format('select %s()', 'lo_open'); BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select 1; select ' || chr(108) || 'o_open(1, 262144)'; END $$", "0007_sample")).toThrow(/calls lo_open/);
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'lo_open'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE '%', format('select %s()', 'lo_open'); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'lo_open()'); END $$", "0007_sample")).not.toThrow();
  });
});
