import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-min-protocol-version-param", () => {
  test("db-withdevlock-min-protocol-version-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?min_protocol_version=x`, async () => "ran")).rejects.toThrow(/min_protocol_version/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?min_protocol_version=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
