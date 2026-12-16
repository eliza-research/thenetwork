import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-send-query", () => {
  test("db-migration-dblink-send-query", () => {
    expect(() => assertMigrationTextAllowed("select dblink_send_query('c', 'select 1')", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("select dblink_send_query /* comment */ ('c', 'select 1')", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("select \"dblink_send_query\"('c', 'select 1')", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_send_query('c', 'select 1'); END $$", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_send_query(''x''); END'", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_send_query(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_send_' || 'query(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select dblink_send_query(''x'')'); END $$", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_send_query(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("-- select dblink_send_query('c', 'select 1')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_send_query('c', 'select 1')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(100) || 'blink_send_query(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_send_query/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(100) || 'blink_send_query(''x'')')", "0007_sample")).not.toThrow();
  });
});
