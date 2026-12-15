import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-requirepeer-param", () => {
  test("db-migrate-url-requirepeer-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?requirepeer=x")).rejects.toThrow(/requirepeer/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/must not carry/);
  });
});
