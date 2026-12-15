import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-sslkey-param", () => {
  test("db-migrate-sslkey-param", async () => {
    { await expect(migrate("postgres://u@localhost:5432/db?sslkey=x")).rejects.toThrow(/sslkey/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x")).rejects.not.toThrow(/sslkey/); }
  });
});
