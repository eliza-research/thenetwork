import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-cast", () => {
  test("db-migration-drop-cast", () => {
    expect(() => assertMigrationTextAllowed("drop cast (int as text)", "0007_sample")).toThrow(/drops a cast/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
