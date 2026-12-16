import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-tablespace-location", () => {
  test("db-migration-pg-tablespace-location", () => {
    expect(() => assertMigrationTextAllowed("select pg_tablespace_location(1)", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("select pg_tablespace_location /* comment */ (1)", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("select \"pg_tablespace_location\"(1)", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_tablespace_location(1); END $$", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_tablespace_location(''x''); END'", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_tablespace_location(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_tablespace_' || 'location(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_tablespace_location(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_tablespace_location(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_tablespace_location(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(116)||chr(97)||chr(98)||chr(108)||chr(101)||chr(115)||chr(112)||chr(97)||chr(99)||chr(101)||chr(95)||chr(108)||chr(111)||chr(99)||chr(97)||chr(116)||chr(105)||chr(111)||chr(110)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_tablespace_location(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_tablespace_location(1)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_tablespace_location(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call pg_tablespace_location().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions pg_tablespace_location() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select pg_tablespace_location()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform pg_tablespace_location(1); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_tablespace_location/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM pg_tablespace_location(1); END $body$", "0007_sample")).toThrow(/calls pg_tablespace_location/);
  });
});
