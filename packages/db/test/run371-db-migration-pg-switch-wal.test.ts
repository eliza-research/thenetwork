import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-switch-wal", () => {
  test("db-migration-pg-switch-wal", () => {
    expect(() => assertMigrationTextAllowed("select pg_switch_wal()", "0007_sample")).toThrow(/calls pg_switch_wal/);
    expect(() => assertMigrationTextAllowed("select pg_switch_wal /* comment */ ()", "0007_sample")).toThrow(/calls pg_switch_wal/);
    expect(() => assertMigrationTextAllowed("-- select pg_switch_wal()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_switch_wal()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_switch_wal\"()", "0007_sample")).toThrow(/calls pg_switch_wal/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_switch_wal(); END $$", "0007_sample")).toThrow(/calls pg_switch_wal/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_switch_wal(); END'", "0007_sample")).toThrow(/calls pg_switch_wal/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
