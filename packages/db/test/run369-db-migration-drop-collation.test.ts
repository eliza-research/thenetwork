import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-collation", () => {
  test("db-migration-drop-collation", () => {
    expect(() => assertMigrationTextAllowed("drop collation en_us", "0007_sample")).toThrow(/drops a collation/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
