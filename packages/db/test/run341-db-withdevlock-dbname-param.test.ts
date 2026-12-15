import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-dbname-param", () => {
  test("db-withdevlock-dbname-param", async () => {
    await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?dbname=network`, async () => "ran")).rejects.toThrow(/dbname/);
    await expect(withDevMigrationLock("postgres://u@localhost:1/db?dbname=network", async () => "ran")).resolves.toBe("ran");
  });
});
