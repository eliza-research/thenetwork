import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-doxxing", () => {
  test("cap-validate-abuse-doxxing", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "abuse_confirmed", member: "a", kind: "doxxing" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "abuse_confirmed", member: "a", kind: "extortion" })).toBeUndefined();
  });
});
