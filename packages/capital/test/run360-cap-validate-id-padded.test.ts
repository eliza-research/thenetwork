import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-id-padded", () => {
  test("cap-validate-id-padded", () => {
    const ev = { id: " e1 ", t: 1000, type: "member_activated", member: "a" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.id).toBe("e1");
  });
});
