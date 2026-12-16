import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-fraud", () => {
  test("cap-validate-abuse-fraud", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "abuse_confirmed", member: "a", kind: "fraud" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "abuse_confirmed", member: "a", kind: "impersonation" })).toBeUndefined();
  });
});
