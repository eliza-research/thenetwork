import { describe, expect, test } from "vitest";
import { DEFAULT_MEMBER_WORK_MODES } from "../src/types.ts";

describe("core-work-modes-default-freeze", () => {
  test("core-work-modes-default-freeze", () => {
    expect(Object.isFrozen(DEFAULT_MEMBER_WORK_MODES)).toBe(true); expect(() => { (DEFAULT_MEMBER_WORK_MODES as Record<string, boolean>).jobsSeeking = false; }).toThrow();
    expect(DEFAULT_MEMBER_WORK_MODES.jobsSeeking).toBe(true); expect(DEFAULT_MEMBER_WORK_MODES.cofounderOpen).toBe(false);
  });
});
