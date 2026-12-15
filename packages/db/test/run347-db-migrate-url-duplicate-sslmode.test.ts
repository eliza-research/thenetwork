import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-duplicate-sslmode", () => {
  test("db-migrate-url-duplicate-sslmode", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslmode=require&sslmode=disable")).rejects.toThrow(/duplicate sslmode/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
