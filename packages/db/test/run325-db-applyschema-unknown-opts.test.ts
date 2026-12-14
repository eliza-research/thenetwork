import { describe, expect, test } from "vitest";
import { applySchema } from "../dev-pg.ts";

describe("db-applyschema-unknown-opts", () => {
  test("db-applyschema-unknown-opts", async () => {
    await expect(applySchema("postgres://localhost:1/db", { resett: true } as never)).rejects.toThrow(/unknown option: resett/);
    const plain = await applySchema("postgres://localhost:1/db", {}).then(() => "resolved", (error: Error) => error.message);
    expect(plain).not.toContain("unknown option");
  });
});
