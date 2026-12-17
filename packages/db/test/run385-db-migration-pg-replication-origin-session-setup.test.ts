import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-replication-origin-session-setup", () => {
  test("db-migration-pg-replication-origin-session-setup", () => {
    expect(() => assertMigrationTextAllowed("select pg_replication_origin_session_setup('o')", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("select pg_replication_origin_session_setup /* comment */ ('o')", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("select \"pg_replication_origin_session_setup\"('o')", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_replication_origin_session_setup('o'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_replication_origin_session_setup(''x''); END'", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_replication_origin_session_setup(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_replication_origin_session_' || 'setup(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE format('select pg_replication_origin_session_setup(''x'')'); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_replication_origin_session_setup(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(112) || 'g_replication_origin_session_setup(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE chr(115)||chr(101)||chr(108)||chr(101)||chr(99)||chr(116)||chr(32)||chr(112)||chr(103)||chr(95)||chr(114)||chr(101)||chr(112)||chr(108)||chr(105)||chr(99)||chr(97)||chr(116)||chr(105)||chr(111)||chr(110)||chr(95)||chr(111)||chr(114)||chr(105)||chr(103)||chr(105)||chr(110)||chr(95)||chr(115)||chr(101)||chr(115)||chr(115)||chr(105)||chr(111)||chr(110)||chr(95)||chr(115)||chr(101)||chr(116)||chr(117)||chr(112)||chr(40)||chr(39)||chr(120)||chr(39)||chr(41); END $$", "0007_sample")).toThrow(/calls pg_replication_origin_session_setup/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select ' || chr(49); END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values (chr(112) || 'g_replication_origin_session_setup(''x'')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("-- select pg_replication_origin_session_setup('o')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_replication_origin_session_setup('o')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
