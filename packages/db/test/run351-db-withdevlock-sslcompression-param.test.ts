import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslcompression-param", () => {
  test("db-withdevlock-sslcompression-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslcompression=x`, async () => "ran")).rejects.toThrow(/sslcompression/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslcompression=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
