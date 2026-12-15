import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-load-balance-mode", () => {
  test("db-migrate-url-load-balance-mode", async () => {
    await expect(migrate("postgres://u@localhost:1/db?load_balance_mode=random")).rejects.toThrow(/load_balance_mode/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/load_balance_mode/);
  });
});
