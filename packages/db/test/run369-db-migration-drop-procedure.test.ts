import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-procedure", () => {
  test("db-migration-drop-procedure", () => {
    expect(() => assertMigrationTextAllowed("drop procedure p()", "0007_sample")).toThrow(/drops a procedure/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
