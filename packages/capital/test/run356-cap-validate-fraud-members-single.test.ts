import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-fraud-members-single", () => {
  test("cap-validate-fraud-members-single", () => {
    const ev = { id: "e1", t: 1000, type: "fraud_confirmed", members: "a" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.members).toEqual(["a"]);
    const empty = { id: "e2", t: 1000, type: "fraud_confirmed", members: "" };
    expect(validateCapitalEvent(empty)).toContain("members");
    expect(empty.members).toBe("");
    const blank = { id: "e3", t: 1000, type: "fraud_confirmed", members: " " };
    expect(validateCapitalEvent(blank)).toContain("members");
    expect(blank.members).toBe(" ");
  });
});
