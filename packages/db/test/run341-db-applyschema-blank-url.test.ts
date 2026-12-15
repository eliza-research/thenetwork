import { describe, expect, test } from "vitest";
import { applySchema } from "../dev-pg.ts";

describe("db-applyschema-blank-url", () => {
  test("db-applyschema-blank-url", async () => {
    await expect(applySchema("  ")).rejects.toThrow(/needs a database url/); await expect(applySchema(null as never)).rejects.toThrow(/needs a database url/);
    await expect(applySchema("postgres://u@localhost:1/db")).rejects.not.toThrow(/needs a database url/);
  });
});
