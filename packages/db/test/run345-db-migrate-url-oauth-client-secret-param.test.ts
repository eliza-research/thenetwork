import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-oauth-client-secret-param", () => {
  test("db-migrate-url-oauth-client-secret-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?oauth_client_secret=x")).rejects.toThrow(/oauth_client_secret/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
