import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-requirepeer-param", () => {
  test("db-withdevlock-requirepeer-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?requirepeer=other`, async () => "ran")).rejects.toThrow(/requirepeer/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?requirepeer=other", async () => "ran")).resolves.toBe("ran"); }
  });
});
