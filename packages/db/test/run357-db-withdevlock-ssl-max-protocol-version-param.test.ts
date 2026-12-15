import { describe, expect, test } from "vitest";
import { withDevMigrationLock, DEV_PG_PORT } from "../migrate.ts";

describe("db-withdevlock-ssl-max-protocol-version-param", () => {
  test("db-withdevlock-ssl-max-protocol-version-param", async () => {
    { await expect(withDevMigrationLock(`postgres://u@localhost:${DEV_PG_PORT}/db?ssl_max_protocol_version=x`, async () => "ran")).rejects.toThrow(/ssl_max_protocol_version/); }
    { await expect(withDevMigrationLock("postgres://u@example.com:5432/db?ssl_max_protocol_version=x", async () => "ran")).resolves.toBe("ran"); }
  });
});
