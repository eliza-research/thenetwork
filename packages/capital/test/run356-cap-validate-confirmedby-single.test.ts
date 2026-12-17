import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-confirmedby-single", () => {
  test("cap-validate-confirmedby-single", () => {
    const ev = { id: "e1", t: 1000, type: "value_received", member: "a", with: ["b"], confirmedBy: "b" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.confirmedBy).toEqual(["b"]);
    const empty = { id: "e2", t: 1000, type: "value_received", member: "a", with: ["b"], confirmedBy: "" };
    expect(validateCapitalEvent(empty)).toContain("confirmedBy");
    expect(empty.confirmedBy).toBe("");
    const failing = { id: "e3", t: 1000, type: "value_received", member: "a", with: "b", confirmedBy: "b" };
    expect(validateCapitalEvent(failing)).toContain("with");
    expect(failing.confirmedBy).toBe("b");
  });
});
