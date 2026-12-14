import { describe, expect, test } from "vitest";
import { hasOrElseThreat, OR_ELSE_THREAT } from "../src/abuse.ts";

describe("core-abuse-or-else-hyphen", () => {
  test("core-abuse-or-else-hyphen", () => {
    expect(hasOrElseThreat("Answer me or-else")).toBe(true);
    expect(hasOrElseThreat("Answer me or else")).toBe(true);
    expect(hasOrElseThreat("Take the train or-else the bus")).toBe(false); expect(hasOrElseThreat("Answer me or-else. Then we talk")).toBe(true); expect(new RegExp(OR_ELSE_THREAT, "i").test("Answer me or-else. Then we talk")).toBe(true);
  });
});
