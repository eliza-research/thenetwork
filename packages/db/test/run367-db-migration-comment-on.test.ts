import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-comment-on", () => {
  test("db-migration-comment-on", () => {
    expect(() => assertMigrationTextAllowed("comment on table t is x", "0007_sample")).toThrow(/comments on an object/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
  });
});
