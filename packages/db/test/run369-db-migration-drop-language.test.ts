import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-language", () => {
  test("db-migration-drop-language", () => {
    expect(() => assertMigrationTextAllowed("drop language plpgsql", "0007_sample")).toThrow(/drops a procedural language/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
