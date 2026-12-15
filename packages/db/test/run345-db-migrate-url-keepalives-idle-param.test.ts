import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-keepalives-idle-param", () => {
  test("db-migrate-url-keepalives-idle-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?keepalives_idle=86400")).rejects.toThrow(/keepalives_idle/); }
    { await expect(migrate("postgres://u@localhost:1/db?KEEPALIVES_IDLE=86400")).rejects.toThrow(/keepalives_idle/); }
    { await expect(migrate("host=localhost keepalives_idle=86400")).rejects.toThrow(/keepalives_idle/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});
