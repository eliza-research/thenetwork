import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslkey-param", () => {
  test("db-migrate-url-sslkey-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?sslkey=x")).rejects.toThrow(/sslkey/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/must not carry/);
  });
});
