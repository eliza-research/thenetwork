import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslcertmode-param", () => {
  test("db-migrate-url-sslcertmode-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslcertmode=disable")).rejects.toThrow(/sslcertmode/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLCERTMODE=disable")).rejects.toThrow(/sslcertmode/); }
    { await expect(migrate("host=localhost sslcertmode=disable")).rejects.toThrow(/sslcertmode/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
