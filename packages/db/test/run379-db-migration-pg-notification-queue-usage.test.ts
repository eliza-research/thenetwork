import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-notification-queue-usage", () => {
  test("db-migration-pg-notification-queue-usage", () => {
    expect(() => assertMigrationTextAllowed("select pg_notification_queue_usage()", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("select pg_notification_queue_usage /* comment */ ()", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("select \"pg_notification_queue_usage\"()", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_notification_queue_usage(); END $$", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_notification_queue_usage(''x''); END'", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_notification_queue_usage(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_notification_queue_' || 'usage(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_notification_queue_usage(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_notification_queue_usage(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_notification_queue_usage(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(110)||chr(111)||chr(116)||chr(105)||chr(102)||chr(105)||chr(99)||chr(97)||chr(116)||chr(105)||chr(111)||chr(110)||chr(95)||chr(113)||chr(117)||chr(101)||chr(117)||chr(101)||chr(95)||chr(117)||chr(115)||chr(97)||chr(103)||chr(101)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_notification_queue_usage(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_notification_queue_usage()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_notification_queue_usage()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on table public.review_migration_probe is $doc$This table does not call pg_notification_queue_usage().$doc$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("comment on column public.review_migration_probe.note is $$mentions pg_notification_queue_usage() only$$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ($doc$select pg_notification_queue_usage()$doc$)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create function f() returns void as $$ begin perform pg_notification_queue_usage(); end $$ language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
    expect(() => assertMigrationTextAllowed("DO $body$ BEGIN PERFORM pg_notification_queue_usage(); END $body$", "0007_sample")).toThrow(/calls pg_notification_queue_usage/);
  });
});
