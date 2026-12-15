import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-value-with-self", () => {
  test("cap-validate-value-with-self", () => {
    const ev = { id: "e1", t: 1000, type: "value_received", member: "a", with: ["a", "b"] };
    expect(validateCapitalEvent(ev)).toBeDefined();
    const ok = { id: "e2", t: 1000, type: "value_received", member: "a", with: ["b"] };
    expect(validateCapitalEvent(ok)).toBeUndefined();
  });
});
