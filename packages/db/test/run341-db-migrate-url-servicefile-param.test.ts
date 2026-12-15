import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-servicefile-param", () => {
  test("db-migrate-url-servicefile-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?servicefile=x")).rejects.toThrow(/servicefile/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/servicefile/);
  });
});
