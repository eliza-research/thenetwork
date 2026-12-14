import { describe, expect, test } from "vitest";
import { toE164 } from "../src/api/join.ts";

describe("ui-toe164-n11", () => {
  test("ui-toe164-n11", () => {
    expect(toE164("911-555-0132")).toBeNull();
    expect(toE164("415-911-0132")).toBeNull();
    expect(toE164("415-555-0132")).toBe("+14155550132");
  });
});
