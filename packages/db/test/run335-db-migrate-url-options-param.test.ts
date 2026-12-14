import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-options-param", () => {
  test("db-migrate-url-options-param", async () => {
    await expect(migrate("postgres://u@localhost:1/db?options=-csearch_path%3Devil")).rejects.toThrow(/options parameter/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/options parameter/);
  });
});
