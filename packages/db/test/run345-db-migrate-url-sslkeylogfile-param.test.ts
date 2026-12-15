import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslkeylogfile-param", () => {
  test("db-migrate-url-sslkeylogfile-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslkeylogfile=/tmp/keys.log")).rejects.toThrow(/sslkeylogfile/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLKEYLOGFILE=x")).rejects.toThrow(/sslkeylogfile/); }
    { await expect(migrate("host=localhost sslkeylogfile=x")).rejects.toThrow(/sslkeylogfile/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
