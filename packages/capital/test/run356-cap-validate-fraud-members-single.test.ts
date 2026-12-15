import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-fraud-members-single", () => {
  test("cap-validate-fraud-members-single", () => {
    const ev = { id: "e1", t: 1000, type: "fraud_confirmed", members: "a" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.members).toEqual(["a"]);
  });
});
