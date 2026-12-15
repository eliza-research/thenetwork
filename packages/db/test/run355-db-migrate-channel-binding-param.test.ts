import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-channel-binding-param", () => {
  test("db-migrate-channel-binding-param", async () => {
    { await expect(migrate("postgres://u@localhost:5432/db?channel_binding=x")).rejects.toThrow(/channel_binding/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x")).rejects.not.toThrow(/channel_binding/); }
  });
});
