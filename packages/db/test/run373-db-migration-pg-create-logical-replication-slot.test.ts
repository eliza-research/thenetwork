import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-create-logical-replication-slot", () => {
  test("db-migration-pg-create-logical-replication-slot", () => {
    expect(() => assertMigrationTextAllowed("select pg_create_logical_replication_slot('s', 'pgoutput')", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("select pg_create_logical_replication_slot /* comment */ ('s', 'pgoutput')", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("select \"pg_create_logical_replication_slot\"('s', 'pgoutput')", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_create_logical_replication_slot('s', 'pgoutput'); END $$", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_create_logical_replication_slot('s', 'pgoutput'); END'", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("-- select pg_create_logical_replication_slot('s', 'pgoutput')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_create_logical_replication_slot('s', 'pgoutput')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_create_logical_replication_slot(''x''); END'", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_create_logical_replication_slot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_create_logical_replication_' || 'slot(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_create_logical_replication_slot(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_create_logical_replication_slot/);
  });
});
