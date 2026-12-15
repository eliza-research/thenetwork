import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-gssdelegation-param", () => {
  test("db-withdevlock-gssdelegation-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?gssdelegation=x`, async () => "ran")).rejects.toThrow(/gssdelegation/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?gssdelegation=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
