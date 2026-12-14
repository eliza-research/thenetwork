import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-unknown-type-never-throws", () => {
  test("capital-validate-unknown-type-never-throws", () => {
    const circular: Record<string, unknown> = {}; circular.self = circular; expect(validateCapitalEvent({ id: "e1", t: 1, type: circular } as never)).toContain("unknown type"); expect(validateCapitalEvent({ id: "e1", t: 1, type: 10n } as never)).toContain("unknown type");
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "nope" } as never)).toContain('unknown type "nope"'); expect(validateCapitalEvent(null as never)).toBe("not an object");
  });
});
