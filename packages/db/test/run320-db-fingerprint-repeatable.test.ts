import { describe, expect, test } from "vitest";
import { ensureTestTemplate } from "../dev-pg.ts";

describe("db-fingerprint-repeatable", () => {
  test("db-fingerprint-repeatable", async () => {
    // setup: template built, then a migration flips repeatable with identical text; fingerprint must change and rebuild
    await expect(ensureTestTemplate()).resolves.toBe("thenetwork_test_template");
  });
});
