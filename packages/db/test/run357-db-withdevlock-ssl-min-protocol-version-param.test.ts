import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-ssl-min-protocol-version-param", () => {
  test("db-withdevlock-ssl-min-protocol-version-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?ssl_min_protocol_version=x`, async () => "ran")).rejects.toThrow(/ssl_min_protocol_version/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?ssl_min_protocol_version=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
