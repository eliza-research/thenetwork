import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-requiressl-param", () => {
  test("db-migrate-requiressl-param", async () => {
    { await expect(migrate("postgres://u@localhost:5432/db?requiressl=1")).rejects.toThrow(/requiressl/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x")).rejects.not.toThrow(/requiressl/); }
  });
});
