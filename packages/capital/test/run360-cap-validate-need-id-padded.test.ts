import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-need-id-padded", () => {
  test("cap-validate-need-id-padded", () => {
    const ev = { id: "e1", t: 1000, type: "need_answered", member: "a", needId: " n1 ", confirmedBy: "b" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.needId).toBe("n1");
  });
});
