import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-coordinator-params", () => {
  test("db-withdevlock-coordinator-params", async () => {
    await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?user=other`, async () => "ran")).rejects.toThrow(/user parameter/);
    await expect(withDevMigrationLock("postgres://u@example.com:5432/db?user=other", async () => "ran")).resolves.toBe("ran");
  });
});
