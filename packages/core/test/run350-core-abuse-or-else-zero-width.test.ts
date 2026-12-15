import { describe, expect, test } from "vitest";
import { hasOrElseThreat } from "../src/abuse.ts";

describe("core-abuse-or-else-zero-width", () => {
  test("core-abuse-or-else-zero-width", () => {
    { expect(hasOrElseThreat("answer me or\u200belse")).toBe(true); expect(hasOrElseThreat("reply or\ufeff else")).toBe(true); }
    { expect(hasOrElseThreat("answer me or else")).toBe(true); expect(hasOrElseThreat("coffee or tea, else water")).toBe(false); }
  });
});
