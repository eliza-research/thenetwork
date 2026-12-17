import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-xact-commit-timestamp", () => {
  test("db-migration-pg-xact-commit-timestamp", () => {
    expect(() => assertMigrationTextAllowed("select pg_xact_commit_timestamp('12345')", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("select pg_xact_commit_timestamp /* comment */ ('12345')", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("select \"pg_xact_commit_timestamp\"('12345')", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_xact_commit_timestamp('12345'); END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_xact_commit_timestamp(''x''); END'", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_xact_commit_timestamp(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_xact_commit_' || 'timestamp(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_xact_commit_timestamp(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_xact_commit_timestamp(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_xact_commit_timestamp(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(120)||chr(97)||chr(99)||chr(116)||chr(95)||chr(99)||chr(111)||chr(109)||chr(109)||chr(105)||chr(116)||chr(95)||chr(116)||chr(105)||chr(109)||chr(101)||chr(115)||chr(116)||chr(97)||chr(109)||chr(112)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_xact_commit_ timestamp ('12345')'; END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("select pg_xact_commit_timestamp_extra('12345')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_xact_commit_timestamp_extra('12345')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_xact_commit_timestamp(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_xact_commit_timestamp('12345')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_xact_commit_timestamp('12345')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %s()', 'pg_xact_commit_timestamp'); END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select %I()', 'pg_xact_commit_timestamp'); END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_xact_commit_timestamp()'; END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE E'select pg_xact_commit_timestamp\\x28\\x29'; END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE ('select pg_xact_commit_timestamp()'); END $$", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as E'begin perform pg_xact_commit_timestamp(); end' language plpgsql", "0007_sample")).toThrow(/calls pg_xact_commit_timestamp/);
    expect(() => assertMigrationTextAllowed("insert into t values ($$select pg_xact_commit_timestamp()$$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($note$Example: pg_xact_commit_timestamp()$note$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select my_pg_xact_commit_timestamp()'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (format('select %s()', 'pg_xact_commit_timestamp'))", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('insert into t values (%L)', 'pg_xact_commit_timestamp()'); END $$", "0007_sample")).not.toThrow();
  });
});
