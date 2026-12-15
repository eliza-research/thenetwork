import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-type-case", () => {
  test("cap-validate-type-case", () => {
    const ev = { id: "e1", t: 1000, type: "Member-Joined", member: "a", age: 30 };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.type).toBe("member_joined");
    expect(validateCapitalEvent({ ...ev, id: "e2", type: "mystery_event" })).toContain("unknown type");
  });
});
