import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-function", () => {
  test("db-migration-drop-function", () => {
    expect(() => assertMigrationTextAllowed("drop function f()", "0007_sample")).toThrow(/drops a function/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
