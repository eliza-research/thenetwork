import { describe, expect, test } from "vitest";
import { assertMigrateUrlAllowed, migrate } from "../migrate.ts";

describe("db-migrate-sslkey-param", () => {
  test("db-migrate-sslkey-param", async () => {
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?sslkey=x")).toThrow(/sslkey/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=x&sslkey=y")).toThrow(/sslkey/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=x")).not.toThrow();
    await expect(migrate("postgres://u@localhost:5432/db?sslkey=x")).rejects.toThrow(/sslkey/);
  });
});
