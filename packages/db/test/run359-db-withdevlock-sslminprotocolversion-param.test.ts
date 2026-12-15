import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslminprotocolversion-param", () => {
  test("db-withdevlock-sslminprotocolversion-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslminprotocolversion=x`, async () => "ran")).rejects.toThrow(/sslminprotocolversion/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslminprotocolversion=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
