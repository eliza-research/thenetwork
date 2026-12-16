import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-tablespace", () => {
  test("db-migration-drop-tablespace", () => {
    expect(() => assertMigrationTextAllowed("drop tablespace ts", "0007_sample")).toThrow(/drops a tablespace/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
