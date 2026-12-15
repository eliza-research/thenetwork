import { describe, expect, test } from "vitest";
import { DEV_PG_PORT, withDevMigrationLock } from "../migrate.ts";

describe("db-withdevlock-loopback-range", () => {
  test("another 127 spelling takes the lock path, a non-loopback host runs directly", async () => {
    let ran = false;
    await expect(withDevMigrationLock(`postgres://no_such_role_run344@127.0.0.2:${DEV_PG_PORT}/db`, async () => { ran = true; return "ran"; })).rejects.toThrow();
    expect(ran).toBe(false);
    await expect(withDevMigrationLock(`postgres://u@192.0.2.1:${DEV_PG_PORT}/db`, async () => "ran")).resolves.toBe("ran");
    for (const host of ["127.1", "127.0.1"]) {
      let shorthandRan = false;
      await expect(withDevMigrationLock(`postgres://no_such_role_run345@${host}:${DEV_PG_PORT}/db`, async () => { shorthandRan = true; return "ran"; })).rejects.toThrow();
      expect(shorthandRan).toBe(false);
    }
    await expect(withDevMigrationLock(`postgres://u@127.999.999.999:${DEV_PG_PORT}/db`, async () => "ran")).resolves.toBe("ran");
  });
});
