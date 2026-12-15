import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslcrldir-param", () => {
  test("db-withdevlock-sslcrldir-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslcrldir=x`, async () => "ran")).rejects.toThrow(/sslcrldir/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslcrldir=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
