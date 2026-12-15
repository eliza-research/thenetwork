import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslcert-param", () => {
  test("db-migrate-url-sslcert-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?sslcert=x")).rejects.toThrow(/sslcert/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/sslcert/);
  });
});
