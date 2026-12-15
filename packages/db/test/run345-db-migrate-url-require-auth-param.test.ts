import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-require-auth-param", () => {
  test("db-migrate-url-require-auth-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?require_auth=password")).rejects.toThrow(/require_auth/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
