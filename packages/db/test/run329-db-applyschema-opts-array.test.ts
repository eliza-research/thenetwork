import { describe, expect, test } from "vitest";
import { applySchema } from "../dev-pg.ts";

describe("db-applyschema-opts-array", () => {
  test("db-applyschema-opts-array", async () => {
    await expect(applySchema("postgres://localhost:1/db", [] as never)).rejects.toThrow(/options must be an object/);
    await expect(applySchema("postgres://localhost:1/db", {})).rejects.not.toThrow(/options must be an object/);
  });
});
