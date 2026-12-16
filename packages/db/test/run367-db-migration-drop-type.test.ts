import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-type", () => {
  test("db-migration-drop-type", () => {
    expect(() => assertMigrationTextAllowed("drop type mood", "0007_sample")).toThrow(/drops a type/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /*x*/ type mood", "0007_sample")).toThrow(/drops a type/);
    expect(() => assertMigrationTextAllowed("drop/*x*/type mood", "0007_sample")).toThrow(/drops a type/);
    expect(() => assertMigrationTextAllowed("drop --c\ntype mood", "0007_sample")).toThrow(/drops a type/);
    expect(() => assertMigrationTextAllowed("-- drop type later\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop type')", "0007_sample")).not.toThrow();
  });
});
