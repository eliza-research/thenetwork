import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-reason-padded", () => {
  test("cap-validate-removal-reason-padded", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_removed", member: "a", reason: " left " })).toBeUndefined();
  });
});
