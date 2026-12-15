import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-channel-binding-param", () => {
  test("db-withdevlock-channel-binding-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?channel_binding=x`, async () => "ran")).rejects.toThrow(/channel_binding/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?channel_binding=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
