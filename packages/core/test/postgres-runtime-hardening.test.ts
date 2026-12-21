import { describe, expect, it } from "vitest";
import { lockDatabaseMigrations, SQL } from "../src/runtime/postgres.ts";

describe("runtime/postgres hardening", () => {
  it("rejects invalid SQL constructor inputs, blank URLs, and bad timeouts", () => {
    expect(() => new SQL("")).toThrow(TypeError);
    expect(() => new SQL("   ")).toThrow(TypeError);
    expect(() => new SQL("postgres://localhost/db\r\n")).toThrow(TypeError);
    expect(() => new SQL(null as unknown as string)).toThrow(TypeError);
    expect(() => new SQL([] as unknown as string)).toThrow(TypeError);
    expect(() => new SQL({ url: "" })).toThrow(TypeError);
    expect(() => new SQL({ url: "   " })).toThrow(TypeError);
    expect(() => new SQL({ url: 123 as unknown as string })).toThrow(TypeError);
    expect(() => new SQL({ url: "postgres://localhost/db", idleTimeout: -1 })).toThrow(RangeError);
    expect(() => new SQL({ url: "postgres://localhost/db", idleTimeout: Number.NaN })).toThrow(RangeError);
    expect(() => new SQL({ url: "postgres://localhost/db", connectionTimeout: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => new SQL({ url: "postgres://localhost/db", onnotice: "bad" as unknown as () => void })).toThrow(TypeError);
  });

  it("rejects unknown array element types and non-array values in SQL.array", async () => {
    const sql = new SQL({ url: "postgres://127.0.0.1:1/postgres", max: 1 });
    try {
      expect(() => sql.array(["a"], "int4" as unknown as "text")).toThrow(RangeError);
      expect(() => sql.array(["a"], "" as unknown as "text")).toThrow(RangeError);
      expect(() => sql.array("not-an-array" as unknown as readonly unknown[], "text")).toThrow(TypeError);

      const textTyped = sql.array(["a", "b"], "text");
      const upperTextTyped = sql.array(["a"], "TEXT");
      const int8Typed = sql.array(["1", "2"], "int8");
      expect(textTyped.type).toBe(1009);
      expect(upperTextTyped.type).toBe(1009);
      expect(int8Typed.type).toBe(1016);
    } finally {
      await (sql as unknown as { close(): Promise<void> }).close();
    }
  });

  it("rejects invalid transaction handle in lockDatabaseMigrations", async () => {
    await expect(lockDatabaseMigrations(null as unknown as SQL)).rejects.toThrow(TypeError);
    await expect(lockDatabaseMigrations({} as unknown as SQL)).rejects.toThrow(TypeError);
  });
});
