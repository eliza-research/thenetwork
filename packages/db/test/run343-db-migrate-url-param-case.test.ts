import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-param-case", () => {
  test("db-migrate-url-param-case", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?SSLCERT=x")).rejects.toThrow(/sslcert/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLKEY=/tmp/key.pem")).rejects.toThrow(/sslkey/); }
    { await expect(migrate("postgres://u@localhost:1/db?%73slcert=x")).rejects.toThrow(/sslcert/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
