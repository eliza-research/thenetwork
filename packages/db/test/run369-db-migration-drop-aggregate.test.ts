import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-aggregate", () => {
  test("db-migration-drop-aggregate", () => {
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
