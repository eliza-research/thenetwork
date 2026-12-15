import { describe, expect, test } from "vitest";
import { withDevMigrationLock } from "../migrate.ts";
import { readFileSync } from "node:fs";

describe("db-loopback-subdomain", () => {
  test("db-loopback-subdomain", async () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain(".localhost"); expect(source).toContain("isLoopbackHost");
    await expect(withDevMigrationLock("postgres://u@example.com:5432/db", async () => "ran")).resolves.toBe("ran");
    expect(source).toContain("isLoopbackHost(coordinator.hostname)"); expect(source).toContain("isLoopbackHost(host)"); expect(source).toContain("toLowerCase()");
  });
});
