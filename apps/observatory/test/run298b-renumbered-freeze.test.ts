import { describe, expect, test } from "vitest";
import { RENUMBERED } from "../../../packages/db/migrate.ts";

describe("RENUMBERED freeze", () => {
  test("the table and its pairs are frozen", () => {
    expect(Object.isFrozen(RENUMBERED)).toBe(true);
    expect(RENUMBERED.every((pair) => Object.isFrozen(pair))).toBe(true);
    expect(() => (RENUMBERED as unknown as string[][]).push(["x", "y"])).toThrow();
    expect(RENUMBERED[0]).toEqual(["0073_erasure_ledger", "0074_erasure_ledger"]);
  });
});
