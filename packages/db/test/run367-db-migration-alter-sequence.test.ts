import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-alter-sequence", () => {
  test("db-migration-alter-sequence", () => {
    expect(() => assertMigrationTextAllowed("alter sequence s restart with 1", "0007_sample")).toThrow(/alters a sequence/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("alter /*x*/ sequence s restart with 1", "0007_sample")).toThrow(/alters a sequence/);
    expect(() => assertMigrationTextAllowed("alter -- note\nsequence s restart with 1", "0007_sample")).toThrow(/alters a sequence/);
    expect(() => assertMigrationTextAllowed("-- note: alter sequence later\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('alter sequence')", "0007_sample")).not.toThrow();
  });
});
