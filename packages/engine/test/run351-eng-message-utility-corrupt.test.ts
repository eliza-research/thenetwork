import { describe, expect, test } from "vitest";
import { messageUtility } from "../src/attention.ts";

describe("eng-message-utility-corrupt", () => {
  test("eng-message-utility-corrupt", () => {
    expect(messageUtility([1, Number.NaN], 1, 0.5)).toBe(-Infinity);
    expect(messageUtility([2], 1, 0.5)).toBe(1.5);
    expect(messageUtility([2], -1, 0.5)).toBe(-Infinity);
  });
});
