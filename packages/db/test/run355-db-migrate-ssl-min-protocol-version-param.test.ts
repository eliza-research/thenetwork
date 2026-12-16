import { describe, expect, test } from "vitest";
import { assertMigrateUrlAllowed, migrate } from "../migrate.ts";

describe("db-migrate-ssl-min-protocol-version-param", () => {
  test("db-migrate-ssl-min-protocol-version-param", async () => {
    await expect(migrate("postgres://u@localhost:5432/db?ssl_min_protocol_version=x")).rejects.toThrow(/ssl_min_protocol_version/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?ssl_min_protocol_version=x")).toThrow(/ssl_min_protocol_version/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=x&ssl_min_protocol_version=TLSv1.2")).toThrow(/ssl_min_protocol_version/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=x")).not.toThrow();
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db")).not.toThrow();
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=ssl_min_protocol_version")).not.toThrow();
  });
});
