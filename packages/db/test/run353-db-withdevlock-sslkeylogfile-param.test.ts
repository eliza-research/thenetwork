import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-sslkeylogfile-param", () => {
  test("db-withdevlock-sslkeylogfile-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?sslkeylogfile=x`, async () => "ran")).rejects.toThrow(/sslkeylogfile/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?sslkeylogfile=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
