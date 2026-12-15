import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-tcp-user-timeout-param", () => {
  test("db-migrate-url-tcp-user-timeout-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?tcp_user_timeout=0")).rejects.toThrow(/tcp_user_timeout/); }
    { await expect(migrate("postgres://u@localhost:1/db?TCP_USER_TIMEOUT=0")).rejects.toThrow(/tcp_user_timeout/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
