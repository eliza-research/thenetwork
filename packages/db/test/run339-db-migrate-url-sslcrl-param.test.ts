import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslcrl-param", () => {
  test("db-migrate-url-sslcrl-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?sslcrl=x")).rejects.toThrow(/sslcrl/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/must not carry/);
  });
});
