import { describe, expect, test } from "vitest";
import { deriveMasterKek, MemoryTrajectoryKeyRing } from "../src/trajectory/keyring.ts";

describe("trajectory master key blankness", () => {
  test("a whitespace-only key of sufficient length is refused", () => {
    expect(() => deriveMasterKek(" ".repeat(32))).toThrow(/must not be blank/);
    expect(() => deriveMasterKek(" \t\n".repeat(16))).toThrow(/must not be blank/);
    expect(() => new MemoryTrajectoryKeyRing(" ".repeat(64))).toThrow(/must not be blank/);
    expect(deriveMasterKek("synthetic-unit-master-key-0123456789")).toHaveLength(32);
  });
});
