import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-vouchedby-padded", () => {
  test("cap-validate-vouchedby-padded", () => {
    const ev = { id: "e1", t: 1000, type: "member_joined", member: "a", age: 30, vouchedBy: " b " };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.vouchedBy).toBe("b");
  });
});
