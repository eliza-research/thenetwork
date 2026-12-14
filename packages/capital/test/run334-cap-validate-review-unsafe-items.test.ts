import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-review-unsafe-items", () => {
  test("cap-validate-review-unsafe-items", () => {
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "review_completed", member: "m1", items: 2 ** 53 })).toBeDefined();
    expect(validateCapitalEvent({ id: "e2", t: 0, type: "review_completed", member: "m1", items: 5 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 0, type: "review_completed", member: "m1", items: 1.5 })).toBeDefined();
  });
});
