import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-target-session-attrs", () => {
  test("db-migrate-url-target-session-attrs", async () => {
    await expect(migrate("postgres://u@localhost:1/db?target_session_attrs=x")).rejects.toThrow(/target_session_attrs/);
    await expect(migrate("postgres://u@localhost:1/db?sslmode=require")).rejects.not.toThrow(/must not carry/);
  });
});
