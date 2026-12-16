import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-drop-replication-slot", () => {
  test("db-migration-pg-drop-replication-slot", () => {
    expect(() => assertMigrationTextAllowed("select pg_drop_replication_slot('s')", "0007_sample")).toThrow(/calls pg_drop_replication_slot/);
    expect(() => assertMigrationTextAllowed("select pg_drop_replication_slot /* comment */ ('s')", "0007_sample")).toThrow(/calls pg_drop_replication_slot/);
    expect(() => assertMigrationTextAllowed("-- select pg_drop_replication_slot('s')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_drop_replication_slot('s')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_drop_replication_slot\"()", "0007_sample")).toThrow(/calls pg_drop_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_drop_replication_slot(); END $$", "0007_sample")).toThrow(/calls pg_drop_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_drop_replication_slot(); END'", "0007_sample")).toThrow(/calls pg_drop_replication_slot/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
