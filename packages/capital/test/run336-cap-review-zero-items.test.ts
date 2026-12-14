import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-review-zero-items", () => {
  test("cap-review-zero-items", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "review_completed", member: "a", items: 0 })).toBeDefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "review_completed", member: "a", items: 1 })).toBeUndefined();
  });
});
