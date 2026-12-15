import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-service-param", () => {
  test("db-withdevlock-service-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?service=other`, async () => "ran")).rejects.toThrow(/service/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?service=other", async () => "ran")).resolves.toBe("ran"); }
  });
});
