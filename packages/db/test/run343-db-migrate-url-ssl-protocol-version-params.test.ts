import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-ssl-protocol-version-params", () => {
  test("db-migrate-url-ssl-protocol-version-params", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslminprotocolversion=TLSv1")).rejects.toThrow(/ssl protocol version/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLMINPROTOCOLVERSION=TLSv1")).rejects.toThrow(/ssl protocol version/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLMAXPROTOCOLVERSION=TLSv1.3")).rejects.toThrow(/ssl protocol version/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
