import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-age-string", () => {
  test("cap-validate-age-string", () => {
    const ev = { id: "e1", t: 1000, type: "member_joined", member: "a", age: "30" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.age).toBe(30);
    expect(validateCapitalEvent({ ...ev, id: "e2", age: "thirty" })).toBe("age must be a finite number or null");
  });
});
