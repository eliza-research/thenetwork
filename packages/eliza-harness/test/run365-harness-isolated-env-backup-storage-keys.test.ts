import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-backup-storage-keys", () => {
  test("harness-isolated-env-backup-storage-keys", () => {
    const env = isolatedEnv({ WASABI_ACCESS_KEY: "x", WASABI_SECRET_ACCESS_KEY: "x", IDRIVE_API_KEY: "x", IDRIVE_SECRET_KEY: "x", CARBONITE_API_KEY: "x", CARBONITE_SECRET_KEY: "x", ACRONIS_API_KEY: "x", ACRONIS_SECRET_KEY: "x", MOZY_API_KEY: "x", MOZY_SECRET_KEY: "x", KEEP_ME: "yes" }); expect(env["WASABI_ACCESS_KEY"]).toBeUndefined(); expect(env["WASABI_SECRET_ACCESS_KEY"]).toBeUndefined(); expect(env["IDRIVE_API_KEY"]).toBeUndefined(); expect(env["IDRIVE_SECRET_KEY"]).toBeUndefined(); expect(env["CARBONITE_API_KEY"]).toBeUndefined(); expect(env["CARBONITE_SECRET_KEY"]).toBeUndefined(); expect(env["ACRONIS_API_KEY"]).toBeUndefined(); expect(env["ACRONIS_SECRET_KEY"]).toBeUndefined(); expect(env["MOZY_API_KEY"]).toBeUndefined(); expect(env["MOZY_SECRET_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
