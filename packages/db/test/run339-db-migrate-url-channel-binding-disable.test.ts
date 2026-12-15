import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-channel-binding-disable", () => {
  test("db-migrate-url-channel-binding-disable", async () => {
    await expect(migrate("postgres://u@localhost:1/db?channel_binding=disable")).rejects.toThrow(/channel binding/);
    await expect(migrate("postgres://u@localhost:1/db?channel_binding=require")).rejects.not.toThrow(/channel binding/);
    await expect(migrate("postgres://u@localhost:1/db?channel_binding=require&channel_binding=disable")).rejects.toThrow(/channel binding/);
  });
});
