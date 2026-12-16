import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-verification-qr", () => {
  test("cap-validate-verification-qr", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["qr_code"], origin: "engine", publicVenue: true })).toBeUndefined();
  });
});
