import { describe, expect, test } from "vitest";
import { migrationDropsTable } from "../migrate.ts";

describe("db-migration-drop-table", () => {
  test("db-migration-drop-table", () => {
    expect(migrationDropsTable("drop table t")).toBe(true);
    expect(migrationDropsTable("drop table if exists t")).toBe(true);
    expect(migrationDropsTable("-- drop table t\ncreate table t (id int)")).toBe(false);
    expect(migrationDropsTable("insert into t values ('drop table t')")).toBe(false);
    expect(migrationDropsTable("create table t (id int)")).toBe(false);
    expect(migrationDropsTable("create table t (note text default 'x -- y'); drop table u")).toBe(true);
    expect(migrationDropsTable("insert into t values ('/*'); drop table u; insert into t values ('*/');")).toBe(true);
  });
});
