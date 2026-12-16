import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-dblink-disconnect", () => {
  test("db-migration-dblink-disconnect", () => {
    expect(() => assertMigrationTextAllowed("select dblink_disconnect('c')", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("select dblink_disconnect /* comment */ ('c')", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("select \"dblink_disconnect\"('c')", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM dblink_disconnect('c'); END $$", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM dblink_disconnect('c'); END'", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("-- select dblink_disconnect('c')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select dblink_disconnect('c')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM dblink_disconnect(''x''); END'", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_disconnect(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select dblink_' || 'disconnect(''x'')'; END $$", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform dblink_disconnect(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls dblink_disconnect/);
    expect(() => assertMigrationTextAllowed("select dblink_cancel_query('c')", "0007_sample")).toThrow(/calls dblink_cancel_query/);
    expect(() => assertMigrationTextAllowed("select dblink_get_result('c')", "0007_sample")).toThrow(/calls dblink_get_result/);
  });
});
