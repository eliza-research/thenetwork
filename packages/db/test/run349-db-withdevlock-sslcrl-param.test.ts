import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslcrl-param", () => {
  test("db-withdevlock-sslcrl-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslcrl=x`, async () => "ran")).rejects.toThrow(/sslcrl/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslcrl=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
