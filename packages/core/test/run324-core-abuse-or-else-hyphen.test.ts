import { describe, expect, test } from "vitest";
import { hasOrElseThreat } from "../src/abuse.ts";

describe("core-abuse-or-else-hyphen", () => {
  test("core-abuse-or-else-hyphen", () => {
    expect(hasOrElseThreat("Answer me or-else")).toBe(true);
    expect(hasOrElseThreat("Answer me or else")).toBe(true);
    expect(hasOrElseThreat("Take the train or-else the bus")).toBe(false);
  });
});
