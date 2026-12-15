import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-serious-string", () => {
  test("cap-validate-serious-string", () => {
    const ev = { id: "e1", t: 1000, type: "safety_flag", member: "a", serious: "true" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.serious).toBe(true);
    expect(validateCapitalEvent({ ...ev, id: "e2", serious: "yes" })).toBe("serious");
  });
});
