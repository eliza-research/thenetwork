import { describe, expect, test } from "vitest";
import { UPDATE_HANDOFF_ASSISTANTS } from "../src/links.ts";

describe("notify-handoff-assistants-freeze", () => {
  test("notify-handoff-assistants-freeze", () => {
    expect(Object.isFrozen(UPDATE_HANDOFF_ASSISTANTS)).toBe(true);
    expect(UPDATE_HANDOFF_ASSISTANTS.length).toBeGreaterThan(0);
  });
});
