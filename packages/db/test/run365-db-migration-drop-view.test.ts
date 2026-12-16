import { describe, expect, test } from "vitest";
import { migrationDropsView } from "../migrate.ts";

describe("db-migration-drop-view", () => {
  test("db-migration-drop-view", () => {
    expect(migrationDropsView("drop view v")).toBe(true);
    expect(migrationDropsView("drop materialized view v")).toBe(true);
    expect(migrationDropsView("-- drop view v\ncreate table t (id int)")).toBe(false);
    expect(migrationDropsView("insert into t values ('drop view v')")).toBe(false);
    expect(migrationDropsView("create table t (id int)")).toBe(false);
    expect(migrationDropsView("insert into t values ('/*'); drop view v; insert into t values ('*/');")).toBe(true);
    expect(migrationDropsView("insert into t values ('--'); drop view v;")).toBe(true);
  });
});
