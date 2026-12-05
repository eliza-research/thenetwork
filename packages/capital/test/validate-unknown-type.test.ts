import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("validateCapitalEvent unknown type", () => {
  it("never throws for a non-JSON type value", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(validateCapitalEvent({ id: "e1", t: 1, type: 1n })).toBe("unknown type bigint");
    expect(validateCapitalEvent({ id: "e2", t: 1, type: circular })).toBe("unknown type object");
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "nope" })).toBe('unknown type "nope"');
  });
});
