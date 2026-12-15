import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-kind-padded", () => {
  test("cap-validate-abuse-kind-padded", () => {
    const ev = { id: "e1", t: 1000, type: "abuse_confirmed", member: "a", kind: " spam " };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.kind).toBe("spam");
  });
});
