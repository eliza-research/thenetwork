import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-domain", () => {
  test("db-migration-drop-domain", () => {
    expect(() => assertMigrationTextAllowed("drop domain email", "0007_sample")).toThrow(/drops a domain/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("DROP /*c*/ DOMAIN email", "0007_sample")).toThrow(/drops a domain/);
    expect(() => assertMigrationTextAllowed("drop -- note\ndomain email", "0007_sample")).toThrow(/drops a domain/);
    expect(() => assertMigrationTextAllowed("-- do not drop domain types\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop domain')", "0007_sample")).not.toThrow();
  });
});
