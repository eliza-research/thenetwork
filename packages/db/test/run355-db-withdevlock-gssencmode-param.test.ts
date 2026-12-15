import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-gssencmode-param", () => {
  test("db-withdevlock-gssencmode-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?gssencmode=x`, async () => "ran")).rejects.toThrow(/gssencmode/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?gssencmode=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
