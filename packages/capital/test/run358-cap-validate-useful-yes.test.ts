import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-useful-yes", () => {
  test("cap-validate-useful-yes", () => {
    const ev = { id: "e1", t: 1000, type: "help_confirmed", helpId: "h1", recipient: "a", useful: "yes" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.useful).toBe(true);
  });
});
