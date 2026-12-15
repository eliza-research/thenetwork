import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-channel-binding-prefer", () => {
  test("db-migrate-url-channel-binding-prefer", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?channel_binding=prefer")).rejects.toThrow(/channel binding/); }
    { await expect(migrate("postgres://u@localhost:1/db?channel_binding=require&channel_binding=disable")).rejects.toThrow(/channel binding/); }
    { await expect(migrate("postgres://u@localhost:1/db?CHANNEL_BINDING=prefer")).rejects.toThrow(/channel binding/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter|channel binding|ssl|gss/); }
  });
});
