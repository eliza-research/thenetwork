import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-items-string", () => {
  test("cap-validate-items-string", () => {
    const ev = { id: "e1", t: 1000, type: "review_completed", member: "a", items: "3" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.items).toBe(3);
    expect(validateCapitalEvent({ ...ev, id: "e2", items: "three" })).toContain("items");
  });
});
