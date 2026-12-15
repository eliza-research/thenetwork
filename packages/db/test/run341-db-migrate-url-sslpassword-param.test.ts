import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslpassword-param", () => {
  test("db-migrate-url-sslpassword-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?sslpassword=x")).rejects.toThrow(/sslpassword/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/sslpassword/);
  });
});
