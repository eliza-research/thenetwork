import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-helper-padded", () => {
  test("cap-validate-helper-padded", () => {
    const ev = { id: "e1", t: 1000, type: "help_given", helper: " a ", recipient: "b", helpId: "h1" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.helper).toBe("a");
  });
});
