import { describe, expect, test } from "vitest";
import { hasOrElseThreat } from "../src/abuse.ts";

describe("core-abuse-threat-invalid-input", () => {
  test("core-abuse-threat-invalid-input", () => {
    { expect(hasOrElseThreat(null as never)).toBe(false); expect(hasOrElseThreat("answer me or else", { start: Number.NaN, end: 5 })).toBe(true); expect(hasOrElseThreat("answer me or else", { start: 10, end: 2 })).toBe(true); expect(hasOrElseThreat("see you soon", { start: Number.NaN, end: 5 })).toBe(false); }
    { expect(hasOrElseThreat("answer me or else")).toBe(true); expect(hasOrElseThreat("see you soon")).toBe(false); }
  });
});
