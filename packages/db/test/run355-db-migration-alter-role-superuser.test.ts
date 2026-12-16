import { describe, expect, test } from "vitest";
import { assertMigrationTextAllowed } from "../migrate.ts";

describe("db-migration-alter-role-superuser", () => {
  test("db-migration-alter-role-superuser", () => {
    expect(() => assertMigrationTextAllowed("alter role app superuser;", "9999_probe")).toThrow(/makes a role superuser/);
    expect(() => assertMigrationTextAllowed("ALTER USER app WITH SUPERUSER;", "9999_probe")).toThrow(/makes a role superuser/);
    expect(() => assertMigrationTextAllowed("create table public.probe (id int);", "9999_probe")).not.toThrow();
    expect(() => assertMigrationTextAllowed("alter role app nosuperuser;", "9999_probe")).not.toThrow();
    expect(() => assertMigrationTextAllowed("alter table public.probe add column note text;", "9999_probe")).not.toThrow();
  });
});
