import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-keepalives-off", () => {
  test("db-migrate-url-keepalives-off", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?keepalives=0")).rejects.toThrow(/keepalives/); }
    { await expect(migrate("postgres://u@localhost:1/db?keepalives=1&keepalives=0")).rejects.toThrow(/keepalives/); }
    { await expect(migrate("postgres://u@localhost:1/db?KEEPALIVES=0")).rejects.toThrow(/keepalives/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
