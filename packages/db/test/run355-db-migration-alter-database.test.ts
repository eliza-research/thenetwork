import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-alter-database", () => {
  test("db-migration-alter-database", () => {
    expect(() => assertMigrationTextAllowed("alter database network set statement_timeout = '5s';", "9999_probe")).toThrow(/alters database settings/);
    expect(() => assertMigrationTextAllowed("ALTER DATABASE network OWNER TO app;", "9999_probe")).toThrow(/alters database settings/);
    expect(() => assertMigrationTextAllowed("create table public.probe (id int);", "9999_probe")).not.toThrow();
    expect(() => assertMigrationTextAllowed("alter table public.probe add column note text;", "9999_probe")).not.toThrow();
  });
});
