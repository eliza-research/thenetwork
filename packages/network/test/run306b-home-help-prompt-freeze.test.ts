import { describe, expect, test } from "vitest";
import { BOUNDED_HOME_HELP_CLARIFICATION, BOUNDED_HOME_HELP_PROMPT } from "../service/bounded-home-help-intake.ts";

describe("bounded home-help prompt", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(BOUNDED_HOME_HELP_PROMPT)).toBe(true);
    expect(Object.isFrozen(BOUNDED_HOME_HELP_CLARIFICATION)).toBe(true);
  });
});
