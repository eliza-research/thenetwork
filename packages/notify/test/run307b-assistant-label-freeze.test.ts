import { describe, expect, test } from "vitest";
import { ASSISTANT_LABEL, UPDATE_HANDOFF_ASSISTANTS } from "../src/links.ts";

describe("assistant labels/handoff", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ASSISTANT_LABEL)).toBe(true);
    expect(Object.isFrozen(UPDATE_HANDOFF_ASSISTANTS)).toBe(true);
  });
});
