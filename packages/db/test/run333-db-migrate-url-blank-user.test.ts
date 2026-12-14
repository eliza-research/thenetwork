import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-blank-user", () => {
  test("db-migrate-url-blank-user", async () => {
    await expect(migrate("postgres://@localhost:1/db")).rejects.toThrow(/must name a user/); await expect(migrate("postgres://:@localhost:1/db")).rejects.toThrow(/must name a user/); await expect(migrate("postgres://%20@localhost:1/db")).rejects.toThrow(/must name a user/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/must name a user/);
  });
});
