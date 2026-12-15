import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-oauth-issuer-param", () => {
  test("db-migrate-url-oauth-issuer-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?oauth_issuer=https://issuer.example")).rejects.toThrow(/oauth_issuer/); }
    { await expect(migrate("postgres://u@localhost:1/db?OAUTH_ISSUER=x")).rejects.toThrow(/oauth_issuer/); }
    { await expect(migrate("host=localhost oauth_issuer=x")).rejects.toThrow(/oauth_issuer/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
