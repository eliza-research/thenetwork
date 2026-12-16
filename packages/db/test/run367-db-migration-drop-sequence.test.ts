import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-sequence", () => {
  test("db-migration-drop-sequence", () => {
    expect(() => assertMigrationTextAllowed("drop sequence s", "0007_sample")).toThrow(/drops a sequence/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
