import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-file-unlink", () => {
  test("db-migration-pg-file-unlink", () => {
    expect(() => assertMigrationTextAllowed("select pg_file_unlink('x')", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("select pg_file_unlink /* comment */ ('x')", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("select \"pg_file_unlink\"('x')", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_file_unlink('x'); END $$", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_file_unlink(''x''); END'", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_file_unlink(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_file_' || 'unlink(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_file_unlink(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_file_unlink(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_file_unlink(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(102)||chr(105)||chr(108)||chr(101)||chr(95)||chr(117)||chr(110)||chr(108)||chr(105)||chr(110)||chr(107)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_file_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_file_unlink(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_file_unlink('x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_file_unlink('x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
