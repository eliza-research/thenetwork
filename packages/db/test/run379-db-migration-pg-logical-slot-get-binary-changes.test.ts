import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-logical-slot-get-binary-changes", () => {
  test("db-migration-pg-logical-slot-get-binary-changes", () => {
    expect(() => assertMigrationTextAllowed("select pg_logical_slot_get_binary_changes('s', null, null)", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("select pg_logical_slot_get_binary_changes /* comment */ ('s', null, null)", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("select \"pg_logical_slot_get_binary_changes\"('s', null, null)", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_logical_slot_get_binary_changes('s', null, null); END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_logical_slot_get_binary_changes(''x''); END'", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_logical_slot_get_binary_changes(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_logical_slot_get_binary_' || 'changes(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_logical_slot_get_binary_changes(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_logical_slot_get_binary_changes(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_logical_slot_get_binary_changes(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(108)||chr(111)||chr(103)||chr(105)||chr(99)||chr(97)||chr(108)||chr(95)||chr(115)||chr(108)||chr(111)||chr(116)||chr(95)||chr(103)||chr(101)||chr(116)||chr(95)||chr(98)||chr(105)||chr(110)||chr(97)||chr(114)||chr(121)||chr(95)||chr(99)||chr(104)||chr(97)||chr(110)||chr(103)||chr(101)||chr(115)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_logical_slot_get_binary_changes(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_logical_slot_get_binary_changes('s', null, null)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_logical_slot_get_binary_changes('s', null, null)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call pg_logical_slot_get_binary_changes().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions pg_logical_slot_get_binary_changes() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select pg_logical_slot_get_binary_changes()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform pg_logical_slot_get_binary_changes('s', null, null); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM pg_logical_slot_get_binary_changes('s', null, null); END $body$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_logical_slot_get_binary_changes'); END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s(%L)', 'pg_logical_slot_get_binary_changes', 'x'); END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %2$s(%1$L)', 'x', 'pg_logical_slot_get_binary_changes'); END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := 'select pg_logical_slot_get_binary_changes(''s'', null, null)'; BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ DECLARE q text := format('select %s()', 'pg_logical_slot_get_binary_changes'); BEGIN EXECUTE q; END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select 1; select ' || chr(112) || 'g_logical_slot_get_binary_changes(''s'', null, null)'; END $$", "0007_sample")).toThrow(/calls pg_logical_slot_get_binary_changes/);
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_logical_slot_get_binary_changes'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE '%', format('select %s()', 'pg_logical_slot_get_binary_changes'); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_logical_slot_get_binary_changes()'); END $$", "0007_sample")).not.toThrow();
  });
});
