import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-fragment", () => {
  test("db-withdevlock-fragment", async () => {
    await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db#frag`, async () => "ran")).rejects.toThrow(/fragment/);
    await expect(withDevMigrationLock("postgres://u@example.com:5432/db#frag", async () => "ran")).resolves.toBe("ran");
  });
});
