import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslcrldir-param", () => {
  test("db-migrate-url-sslcrldir-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslcrldir=/tmp/crl")).rejects.toThrow(/sslcrldir/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLCRLDIR=x")).rejects.toThrow(/sslcrldir/); }
    { await expect(migrate("host=localhost sslcrldir=x")).rejects.toThrow(/sslcrldir/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
