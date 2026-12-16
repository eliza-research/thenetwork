import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-stalking", () => {
  test("cap-validate-abuse-stalking", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "abuse_confirmed", member: "a", kind: "stalking" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "abuse_confirmed", member: "a", kind: "threats" })).toBeUndefined();
  });
});
