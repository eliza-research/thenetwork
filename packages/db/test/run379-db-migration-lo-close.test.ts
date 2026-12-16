import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-close", () => {
  test("db-migration-lo-close", () => {
    expect(() => assertMigrationTextAllowed("select lo_close(0)", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("select lo_close /* comment */ (0)", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("select \"lo_close\"(0)", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_close(0); END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM lo_close(''x''); END'", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_close(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select lo_' || 'close(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select lo_close(''x'')'); END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform lo_close(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(108) || 'o_close(''x'')'; END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(108)||chr(111)||chr(95)||chr(99)||chr(108)||chr(111)||chr(115)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(108) || 'o_close(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select lo_close(0)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_close(0)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call lo_close().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions lo_close() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select lo_close()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform lo_close(0); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM lo_close(0); END $body$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'lo_close'); END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(%L)', 'lo_close', 'x'); END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %2$s(%1$L)', 'x', 'lo_close'); END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := 'select lo_close(0)'; BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := format('select %s()', 'lo_close'); BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select 1; select ' || chr(108) || 'o_close(0)'; END $$", "0007_sample")).toThrow(/calls lo_close/);
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'lo_close'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE '%', format('select %s()', 'lo_close'); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'lo_close()'); END $$", "0007_sample")).not.toThrow();
  });
});
