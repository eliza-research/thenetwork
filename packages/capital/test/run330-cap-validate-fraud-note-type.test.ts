import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-fraud-note-type", () => {
  test("cap-validate-fraud-note-type", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["m1"], note: 123 })).toBe("note"); expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["m1"], note: " padded " })).toBe("note");
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["m1"], note: "ring" })).toBeUndefined(); expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["m1"] })).toBeUndefined();
  });
});
