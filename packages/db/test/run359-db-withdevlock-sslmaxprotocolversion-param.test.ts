import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslmaxprotocolversion-param", () => {
  test("db-withdevlock-sslmaxprotocolversion-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslmaxprotocolversion=x`, async () => "ran")).rejects.toThrow(/sslmaxprotocolversion/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslmaxprotocolversion=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
