import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslcertmode-param", () => {
  test("db-withdevlock-sslcertmode-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslcertmode=x`, async () => "ran")).rejects.toThrow(/sslcertmode/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslcertmode=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
