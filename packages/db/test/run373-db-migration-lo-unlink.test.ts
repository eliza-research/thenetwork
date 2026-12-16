import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-lo-unlink", () => {
  test("db-migration-lo-unlink", () => {
    expect(() => assertMigrationTextAllowed("select lo_unlink(1)", "0007_sample")).toThrow(/calls lo_unlink/);
    expect(() => assertMigrationTextAllowed("select lo_unlink /* comment */ (1)", "0007_sample")).toThrow(/calls lo_unlink/);
    expect(() => assertMigrationTextAllowed("select \"lo_unlink\"(1)", "0007_sample")).toThrow(/calls lo_unlink/);
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN PERFORM lo_unlink(1); END $$", "0007_sample")).toThrow(/calls lo_unlink/);
    expect(() => assertMigrationTextAllowed("DO 'BEGIN PERFORM lo_unlink(1); END'", "0007_sample")).toThrow(/calls lo_unlink/);
    expect(() => assertMigrationTextAllowed("-- select lo_unlink(1)\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select lo_unlink(1)')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DO $$ BEGIN RAISE NOTICE 'x'; END $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
