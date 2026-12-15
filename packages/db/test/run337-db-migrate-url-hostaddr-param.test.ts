import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-hostaddr-param", () => {
  test("db-migrate-url-hostaddr-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?hostaddr=203.0.113.9")).rejects.toThrow(/hostaddr/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/hostaddr/);
    await expect(migrate("postgres://u@localhost:1/db?HOSTADDR=203.0.113.9")).rejects.toThrow(/hostaddr/); await expect(migrate("postgres://u@localhost:1/db?HostAddr=203.0.113.9")).rejects.toThrow(/hostaddr/);
  });
});
