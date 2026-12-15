import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-client-encoding-param", () => {
  test("db-withdevlock-client-encoding-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?client_encoding=x`, async () => "ran")).rejects.toThrow(/client_encoding/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?client_encoding=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
