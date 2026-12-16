import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-pg-create-restore-point", () => {
  test("db-migration-pg-create-restore-point", () => {
    expect(() => assertMigrationTextAllowed("select pg_create_restore_point('x')", "0007_sample")).toThrow(/calls pg_create_restore_point/);
    expect(() => assertMigrationTextAllowed("select pg_create_restore_point /* comment */ ('x')", "0007_sample")).toThrow(/calls pg_create_restore_point/);
    expect(() => assertMigrationTextAllowed("-- select pg_create_restore_point('x')\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('select pg_create_restore_point('x')')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
