import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-replication-slot-advance", () => {
  test("db-migration-pg-replication-slot-advance", () => {
    expect(() => assertMigrationTextAllowed("select pg_replication_slot_advance('s', '0/0')", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("select pg_replication_slot_advance /* comment */ ('s', '0/0')", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("select \"pg_replication_slot_advance\"('s', '0/0')", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_replication_slot_advance('s', '0/0'); END $$", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_replication_slot_advance('s', '0/0'); END'", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("-- select pg_replication_slot_advance('s', '0/0')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_replication_slot_advance('s', '0/0')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO LANGUAGE plpgsql 'BEGIN PERFORM pg_replication_slot_advance(''x''); END'", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_replication_slot_advance(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN EXECUTE 'select pg_replication_slot_' || 'advance(''x'')'; END $$", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
    expect(() => assertMigrationTextAllowed("create function f() returns void as 'begin perform pg_replication_slot_advance(''x''); end' language plpgsql; select f()", "0007_sample")).toThrow(/calls pg_replication_slot_advance/);
  });
});
