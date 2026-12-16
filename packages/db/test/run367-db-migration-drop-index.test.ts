import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-index", () => {
  test("db-migration-drop-index", () => {
    expect(() => assertMigrationTextAllowed("drop index idx", "0007_sample")).toThrow(/drops an index/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
