import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-coordinator-password", () => {
  test("db-withdevlock-coordinator-password", async () => {
    { await expect(withDevMigrationLock(`postgres://u:secret@localhost:${DEV_PG_PORT}/db`, async () => "ran")).rejects.toThrow(/password/); }
    { await expect(withDevMigrationLock("postgres://u:secret@example.com:5432/db", async () => "ran")).resolves.toBe("ran"); }
  });
});
