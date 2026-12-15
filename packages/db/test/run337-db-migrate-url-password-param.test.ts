import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-password-param", () => {
  test("db-migrate-url-password-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?password=secret")).rejects.toThrow(/password parameter/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/password parameter/);
  });
});
