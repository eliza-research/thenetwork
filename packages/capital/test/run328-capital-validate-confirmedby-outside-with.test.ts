import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-confirmedby-outside-with", () => {
  test("capital-validate-confirmedby-outside-with", () => {
    const ev = { id: "e1", t: 1, type: "value_received", member: "a", with: ["b"], confirmedBy: ["z"] }; expect(validateCapitalEvent(ev as never)).toContain("confirmedBy");
    const ev2 = { id: "e1", t: 1, type: "value_received", member: "a", with: ["b"], confirmedBy: ["b"] }; expect(validateCapitalEvent(ev2 as never)).toBeUndefined();
  });
});
