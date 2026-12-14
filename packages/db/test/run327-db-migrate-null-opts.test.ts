import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-null-opts", () => {
  test("db-migrate-null-opts", async () => {
    await expect(migrate("postgres://localhost:1/db", null as never)).rejects.toThrow(/options must be an object/); await expect(migrate("postgres://localhost:1/db", [] as never)).rejects.toThrow(/options must be an object/);
    const err = await migrate("postgres://localhost:1/db", {}).catch((e: unknown) => e); expect(String(err)).not.toContain("options must be an object");
  });
});
