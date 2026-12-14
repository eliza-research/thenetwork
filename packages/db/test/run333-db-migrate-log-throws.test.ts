import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { migrate } from "../migrate.ts";

describe("db-migrate-log-throws", () => {
  test("db-migrate-log-throws", async () => {
    const source = readFileSync(new URL("../migrate.ts", import.meta.url), "utf8"); expect(source).toContain("opts.log?.(s)"); expect(source).not.toContain("opts.log?.(`applied"); await expect(migrate("postgres://u@localhost:1/db", { log: () => { throw new Error("log boom"); } })).rejects.not.toThrow(/log boom/);
    await expect(migrate("postgres://u@localhost:1/db")).rejects.toThrow();
  });
});
