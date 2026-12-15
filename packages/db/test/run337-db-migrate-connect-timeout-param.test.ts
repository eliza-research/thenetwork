import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-connect-timeout-param", () => {
  test("db-migrate-connect-timeout-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?connect_timeout=0")).rejects.toThrow(/connect_timeout/); await expect(migrate("postgres://u@localhost:1/db?connect_timeout=99999")).rejects.toThrow(/connect_timeout/);
    await expect(migrate("postgres://u@localhost:1/db?connect_timeout=5")).rejects.not.toThrow(/connect_timeout/);
    await expect(migrate("postgres://u@localhost:1/db?connect_timeout=5&connect_timeout=0")).rejects.toThrow(/connect_timeout/);
  });
});
