import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-fragment", () => {
  test("db-migrate-url-fragment", async () => {
    await expect(migrate("postgres://localhost:1/db#frag")).rejects.toThrow(/fragment/);
    await expect(migrate("postgres://localhost:1/db")).rejects.not.toThrow(/fragment/);
  });
});
