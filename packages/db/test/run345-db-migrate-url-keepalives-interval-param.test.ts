import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-keepalives-interval-param", () => {
  test("db-migrate-url-keepalives-interval-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?keepalives_interval=86400")).rejects.toThrow(/keepalives_interval/); }
    { await expect(migrate("postgres://u@localhost:1/db?KEEPALIVES_INTERVAL=x")).rejects.toThrow(/keepalives_interval/); }
    { await expect(migrate("host=localhost keepalives_interval=x")).rejects.toThrow(/keepalives_interval/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
