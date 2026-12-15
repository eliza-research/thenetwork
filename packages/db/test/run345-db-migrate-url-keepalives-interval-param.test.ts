import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-keepalives-interval-param", () => {
  test("db-migrate-url-keepalives-interval-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?keepalives_interval=86400")).rejects.toThrow(/keepalives_interval/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
