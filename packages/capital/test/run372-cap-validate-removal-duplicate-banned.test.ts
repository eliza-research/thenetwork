import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-duplicate-banned", () => {
  test("cap-validate-removal-duplicate-banned", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_removed", member: "a", reason: "duplicate" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "member_removed", member: "a", reason: "banned" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "member_removed", member: "a", reason: "bogus" })).toBeDefined();
  });
});
