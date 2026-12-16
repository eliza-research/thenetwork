import { describe, expect, test } from "vitest";
import { migrationCreatesIndex } from "../migrate.ts";

describe("db-migration-create-index", () => {
  test("db-migration-create-index", () => {
    expect(migrationCreatesIndex("create index i on t (id)")).toBe(true);
    expect(migrationCreatesIndex("create unique index concurrently i on t (id)")).toBe(true);
    expect(migrationCreatesIndex("-- create index i\ncreate table t (id int)")).toBe(false);
    expect(migrationCreatesIndex("insert into t values ('create index i')")).toBe(false);
    expect(migrationCreatesIndex("create table t (id int)")).toBe(false);
    expect(migrationCreatesIndex("insert into t values ('--'); create index i on t (id);")).toBe(true);
    expect(migrationCreatesIndex("insert into t values ('/*'); create index i on t (id); insert into t values ('*/');")).toBe(true);
  });
});
