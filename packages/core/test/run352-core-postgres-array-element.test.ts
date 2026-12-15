import { describe, expect, test } from "vitest";
import { SQL } from "../src/runtime/postgres.ts";

describe("core-postgres-array-element", () => {
  test("core-postgres-array-element", () => {
    { const sql = SQL("postgres://u@localhost/db"); expect(() => sql.array([1, 2], "int4" as never)).toThrow(/unknown postgres array element/); }
    { const sql = SQL("postgres://u@localhost/db"); expect(sql.array(["a"], "text")).toBeDefined(); expect(sql.array([1], "int8")).toBeDefined(); }
  });
});
