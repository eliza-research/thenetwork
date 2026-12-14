import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslmode-disable", () => {
  test("db-migrate-url-sslmode-disable", async () => {
    await expect(migrate("postgres://u@localhost:1/db?sslmode=disable")).rejects.toThrow(/disable ssl/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/disable ssl/);
  });
});
