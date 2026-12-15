import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-useful-string", () => {
  test("cap-validate-useful-string", () => {
    const ev = { id: "e1", t: 1000, type: "help_confirmed", helpId: "h1", recipient: "b", useful: "true" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.useful).toBe(true);
    expect(validateCapitalEvent({ ...ev, id: "e2", useful: "yes" })).toBe("useful");
  });
});
