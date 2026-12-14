import { describe, expect, test } from "vitest";
import { withDevMigrationLock } from "../migrate.ts";

describe("db-devlock-default-port", () => {
  test("db-devlock-default-port", async () => {
    // setup: OBSERVATORY_PG_PORT=5432 in the test env; a portless loopback url is the dev server
    await expect(withDevMigrationLock("postgres://u@localhost/network", async () => "ran")).rejects.toThrow();
  });
});
