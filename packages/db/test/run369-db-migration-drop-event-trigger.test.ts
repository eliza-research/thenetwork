import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-drop-event-trigger", () => {
  test("db-migration-drop-event-trigger", () => {
    expect(() => assertMigrationTextAllowed("drop event trigger et", "0007_sample")).toThrow(/drops an event trigger/);
    expect(() => assertMigrationTextAllowed("create table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop /* reviewed */ event trigger et", "0007_sample")).toThrow(/drops an event trigger/);
    expect(() => assertMigrationTextAllowed("drop -- reviewed\nevent trigger et", "0007_sample")).toThrow(/drops an event trigger/);
    expect(() => assertMigrationTextAllowed("-- drop event trigger\ncreate table t (id int)", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("insert into t values ('drop event trigger')", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("do $$ begin raise notice 'drop event trigger'; end $$", "0007_sample")).not.toThrow();
    expect(() => assertMigrationTextAllowed("drop aggregate agg(int)", "0007_sample")).toThrow(/drops an aggregate/);
    expect(() => assertMigrationTextAllowed("drop rule r on t", "0007_sample")).toThrow(/drops a rule/);
  });
});
