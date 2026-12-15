import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-keepalives-count-param", () => {
  test("db-migrate-url-keepalives-count-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?keepalives_count=100000")).rejects.toThrow(/keepalives_count/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
