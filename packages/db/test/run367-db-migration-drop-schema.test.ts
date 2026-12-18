import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-schema", () => {
  test("db-migration-drop-schema", () => {
    expect(() => assertMigrationTextAllowed("drop schema app cascade", "0007_sample")).toThrow(/drops a schema/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop/**/schema app cascade", "0007_sample")).toThrow(/drops a schema/);
    expect(() => assertMigrationTextAllowed("drop --c\nschema app", "0007_sample")).toThrow(/drops a schema/);
    expect(() => assertMigrationTextAllowed("-- drop schema app\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("select 'drop schema app'", "0007_sample")).not.toThrow();
  });
});
