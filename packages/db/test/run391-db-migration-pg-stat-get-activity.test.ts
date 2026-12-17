import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-get-activity", () => {
  test("db-migration-pg-stat-get-activity", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_get_activity(12345)", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("select pg_stat_get_activity /* comment */ (12345)", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("select \"pg_stat_get_activity\"(12345)", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_get_activity(12345); END $$", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_stat_get_activity(''x''); END'", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_get_activity(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_get_' || 'activity(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_stat_get_activity(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_stat_get_activity(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_stat_get_activity(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(115)||chr(116)||chr(97)||chr(116)||chr(95)||chr(103)||chr(101)||chr(116)||chr(95)||chr(97)||chr(99)||chr(116)||chr(105)||chr(118)||chr(105)||chr(116)||chr(121)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_stat_get_ activity (12345)'; END $$", "0007_sample")).toThrow(/calls pg_stat_get_activity/);
    expect(() => assertMigrationTextAllowed("select pg_stat_get_activity_extra(12345)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_get_activity_extra(12345)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_stat_get_activity(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_stat_get_activity(12345)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_get_activity(12345)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
