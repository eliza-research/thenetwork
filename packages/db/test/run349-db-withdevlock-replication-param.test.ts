import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-replication-param", () => {
  test("db-withdevlock-replication-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?replication=x`, async () => "ran")).rejects.toThrow(/replication/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?replication=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
