import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-help-confirmed-helpid-padded", () => {
  test("cap-validate-help-confirmed-helpid-padded", () => {
    const ev = { id: "e1", t: 1000, type: "help_confirmed", helpId: " h1 ", recipient: "b", useful: true };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.helpId).toBe("h1");
  });
});
