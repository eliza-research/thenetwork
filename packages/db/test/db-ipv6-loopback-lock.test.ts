import { describe, expect, test } from "vitest";
import { DEV_PG_PORT, withDevMigrationLock } from "../migrate.ts";

describe("db-ipv6-loopback-lock", () => {
  test("an IPv6 loopback dev database takes the coordinator lock path", async () => {
    // URL.hostname serialises an IPv6 host without brackets ("::1", and the
    // expanded spelling normalises to the same), so the lock guard must match
    // that form. Taking the lock path means the action does not run when the
    // coordinator connection cannot be made, instead of running unlocked.
    for (const host of ["[::1]", "[0:0:0:0:0:0:0:1]"]) {
      let ran = false;
      await expect(
        withDevMigrationLock(`postgres://no_such_role_ipv6@${host}:${DEV_PG_PORT}/db`, async () => {
          ran = true;
          return "ran";
        }),
      ).rejects.toThrow();
      expect(ran).toBe(false);
    }
  });

  test("a non-loopback host still runs directly", async () => {
    await expect(withDevMigrationLock(`postgres://u@192.0.2.1:${DEV_PG_PORT}/db`, async () => "ran")).resolves.toBe("ran");
  });
});
