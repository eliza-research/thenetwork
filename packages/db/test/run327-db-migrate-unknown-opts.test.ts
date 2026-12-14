import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-unknown-opts", () => {
  test("db-migrate-unknown-opts", async () => {
    await expect(migrate("postgres://localhost:1/db", { resets: true } as never)).rejects.toThrow(/unknown option/);
    const err = await migrate("postgres://localhost:1/db", { reset: false }).catch((e: unknown) => e); expect(String(err)).not.toContain("unknown option");
  });
});
