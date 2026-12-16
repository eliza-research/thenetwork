import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-stat-reset", () => {
  test("db-migration-pg-stat-reset", () => {
    expect(() => assertMigrationTextAllowed("select pg_stat_reset()", "0007_sample")).toThrow(/calls pg_stat_reset/);
    expect(() => assertMigrationTextAllowed("select pg_stat_reset /* comment */ ()", "0007_sample")).toThrow(/calls pg_stat_reset/);
    expect(() => assertMigrationTextAllowed("-- select pg_stat_reset()\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_stat_reset()')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select \"pg_stat_reset\"()", "0007_sample")).toThrow(/calls pg_stat_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM pg_stat_reset(); END $$", "0007_sample")).toThrow(/calls pg_stat_reset/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM pg_stat_reset(); END'", "0007_sample")).toThrow(/calls pg_stat_reset/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
  });
});
