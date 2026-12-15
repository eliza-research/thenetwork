import { describe, expect, test } from "vitest";
import { SQL } from "../src/runtime/postgres.ts";

describe("core-postgres-open-validation", () => {
  test("core-postgres-open-validation", async () => {
    expect(() => SQL("  ")).toThrow(/blank/); expect(() => SQL({ url: " " })).toThrow(/blank/); expect(() => SQL({ idleTimeout: -1 })).toThrow(/idleTimeout/); expect(() => SQL({ connectionTimeout: Number.NaN })).toThrow(/connectionTimeout/);
    const sql = SQL({ url: "postgres://localhost:1/db", idleTimeout: 1 }); expect(sql).toBeDefined(); await (sql as never as { close(): Promise<void> }).close();
  });
});
