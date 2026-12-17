import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-last-committed-xact", () => {
  test("db-migration-pg-last-committed-xact", () => {
    expect(() => assertMigrationTextAllowed("select pg_last_committed_xact()", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("select pg_last_committed_xact /* comment */ ()", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("select \"pg_last_committed_xact\"()", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_last_committed_xact(); END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_last_committed_xact(''x''); END'", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_last_committed_xact(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_last_committed_' || 'xact(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_last_committed_xact(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_last_committed_xact(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_last_committed_xact(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(108)||chr(97)||chr(115)||chr(116)||chr(95)||chr(99)||chr(111)||chr(109)||chr(109)||chr(105)||chr(116)||chr(116)||chr(101)||chr(100)||chr(95)||chr(120)||chr(97)||chr(99)||chr(116)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_last_committed_ xact ()'; END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("select pg_last_committed_xact_extra()", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_last_committed_xact_extra()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_last_committed_xact(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_last_committed_xact()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_last_committed_xact()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_last_committed_xact'); END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_last_committed_xact'); END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_last_committed_xact()'; END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_last_committed_xact\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_last_committed_xact()'); END $$", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_last_committed_xact(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_last_committed_xact/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_last_committed_xact()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_last_committed_xact()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_last_committed_xact()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_last_committed_xact'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_last_committed_xact()'); END $$", "0007_sample")).not.toThrow();
  });
});
