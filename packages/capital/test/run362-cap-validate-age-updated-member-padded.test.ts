import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-age-updated-member-padded", () => {
  test("cap-validate-age-updated-member-padded", () => {
    const ev = { id: "e1", t: 1000, type: "age_updated", member: " a ", age: 31 };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.member).toBe("a");
  });
});
