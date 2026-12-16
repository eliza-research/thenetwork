import { describe, expect, test } from "vitest";
import { migrationCreatesView } from "../migrate.ts";

describe("db-migration-create-view", () => {
  test("db-migration-create-view", () => {
    expect(migrationCreatesView("create view v as select 1")).toBe(true);
    expect(migrationCreatesView("create materialized view v as select 1")).toBe(true);
    expect(migrationCreatesView("-- create view v\ncreate table t (id int)")).toBe(false);
    expect(migrationCreatesView("insert into t values ('create view v')")).toBe(false);
    expect(migrationCreatesView("create table t (id int)")).toBe(false);
    expect(migrationCreatesView("create temp recursive view v as select 1")).toBe(true);
    expect(migrationCreatesView("create or replace temporary recursive view v as select 1")).toBe(true);
    expect(migrationCreatesView("insert into t values ('--'); create view v as select 1;")).toBe(true);
  });
});
