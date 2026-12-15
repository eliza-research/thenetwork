import { describe, expect, test } from "vitest";
import { MeetupIcsLeakError } from "../src/ics.ts";

describe("core-ics-leak-reasons-frozen", () => {
  test("core-ics-leak-reasons-frozen", () => {
    { const err = new MeetupIcsLeakError(["contact:email"]); expect(Object.isFrozen(err.reasons)).toBe(true); expect(() => (err.reasons as string[]).push("x")).toThrow(); }
    { expect(new MeetupIcsLeakError(["a", "b"]).reasons).toEqual(["a", "b"]); }
    { const err = new MeetupIcsLeakError(["contact"]); expect(() => { (err as { reasons: string[] }).reasons = ["clean"]; }).toThrow(); expect(err.reasons).toEqual(["contact"]); }
  });
});
