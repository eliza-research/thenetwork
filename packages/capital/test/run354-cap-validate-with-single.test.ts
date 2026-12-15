import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-with-single", () => {
  test("cap-validate-with-single", () => {
    const ev = { id: "e1", t: 1000, type: "value_received", member: "a", with: "b" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.with).toEqual(["b"]);
  });
});
