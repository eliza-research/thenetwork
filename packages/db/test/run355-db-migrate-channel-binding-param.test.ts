import { describe, expect, test } from "vitest";
import { assertMigrateUrlAllowed, migrate } from "../migrate.ts";

describe("db-migrate-channel-binding-param", () => {
  test("db-migrate-channel-binding-param", async () => {
    await expect(migrate("postgres://u@localhost:5432/db?channel_binding=x")).rejects.toThrow(/channel_binding/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?channel_binding=x")).toThrow(/channel_binding/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=x&channel_binding=require")).toThrow(/channel_binding/);
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=x")).not.toThrow();
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db")).not.toThrow();
    expect(() => assertMigrateUrlAllowed("postgres://u@localhost:5432/db?application_name=channel_binding")).not.toThrow();
  });
});
