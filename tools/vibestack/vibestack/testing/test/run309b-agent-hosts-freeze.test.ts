import { describe, expect, test } from "vitest";
import { AGENT_HOSTS } from "../../skill-links.ts";

describe("agent hosts", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(AGENT_HOSTS)).toBe(true);
  });
});
