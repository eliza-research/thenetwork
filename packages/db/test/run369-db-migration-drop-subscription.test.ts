import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-subscription", () => {
  test("db-migration-drop-subscription", () => {
    expect(() => assertMigrationTextAllowed("drop subscription sub", "0007_sample")).toThrow(/drops a subscription/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ subscription sub", "0007_sample")).toThrow(/drops a subscription/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\nsubscription sub", "0007_sample")).toThrow(/drops a subscription/);
    expect(() => assertMigrationTextAllowed("-- drop subscription\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop subscription')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop subscription'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
