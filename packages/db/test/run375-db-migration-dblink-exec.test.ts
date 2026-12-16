import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-exec", () => {
  test("db-migration-dblink-exec", () => {
    expect(() => assertMigrationTextAllowed("select dblink_exec('c', 'select 1')", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("select dblink_exec /* comment */ ('c', 'select 1')", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("select \"dblink_exec\"('c', 'select 1')", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_exec('c', 'select 1'); END $$", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_exec(''x''); END'", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_exec(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_' || 'exec(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_exec(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_exec(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("-- select dblink_exec('c', 'select 1')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_exec('c', 'select 1')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_exec(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_exec/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_exec(''x'')')", "0007_sample")).not.toThrow();
  });
});
