import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-fraud-duplicate-members", () => {
  test("cap-validate-fraud-duplicate-members", () => {
    const ev = { id: "e1", t: 1000, type: "fraud_confirmed", members: ["a", "a", "b"] };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.members).toEqual(["a", "b"]);
  });
});
