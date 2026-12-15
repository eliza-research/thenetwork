import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-oauth-client-id-param", () => {
  test("db-migrate-url-oauth-client-id-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?oauth_client_id=other-client")).rejects.toThrow(/oauth_client_id/); }
    { await expect(migrate("postgres://u@localhost:1/db?OAUTH_CLIENT_ID=other-client")).rejects.toThrow(/oauth_client_id/); }
    { await expect(migrate("host=localhost oauth_client_id=other-client")).rejects.toThrow(/oauth_client_id/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
