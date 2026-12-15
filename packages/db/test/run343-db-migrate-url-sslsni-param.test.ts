import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslsni-param", () => {
  test("db-migrate-url-sslsni-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslsni=0")).rejects.toThrow(/sslsni/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLSNI=0")).rejects.toThrow(/sslsni/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
