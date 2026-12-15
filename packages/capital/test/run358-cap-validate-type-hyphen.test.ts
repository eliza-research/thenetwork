import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-type-hyphen", () => {
  test("cap-validate-type-hyphen", () => {
    const ev = { id: "e1", t: 1000, type: "member-joined", member: "a", age: 30 };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.type).toBe("member_joined");
  });
});
