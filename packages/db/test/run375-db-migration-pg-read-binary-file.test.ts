import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-read-binary-file", () => {
  test("db-migration-pg-read-binary-file", () => {
    expect(() => assertMigrationTextAllowed("select pg_read_binary_file('x')", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("select pg_read_binary_file /* comment */ ('x')", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("select \"pg_read_binary_file\"('x')", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_read_binary_file('x'); END $$", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_read_binary_file(''x''); END'", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_read_binary_file(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_read_binary_' || 'file(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_read_binary_file(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_read_binary_file(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("-- select pg_read_binary_file('x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_read_binary_file('x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_read_binary_file(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_read_binary_file/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_read_binary_file(''x'')')", "0007_sample")).not.toThrow();
  });
});
