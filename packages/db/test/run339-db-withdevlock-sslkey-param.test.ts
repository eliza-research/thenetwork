import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslkey-param", () => {
  test("db-withdevlock-sslkey-param", async () => {
    await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslkey=/tmp/k.pem`, async () => "ran")).rejects.toThrow(/client certificate/);
    await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslkey=/tmp/k.pem", async () => "ran")).resolves.toBe("ran");
  });
});
