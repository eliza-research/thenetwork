import { describe, expect, test } from "vitest";
import { ACCEPTED_PARTICIPATION_STATUSES, countsAsAcceptance } from "../src/projector.ts";

describe("accepted participation statuses freeze", () => {
  test("the status list is frozen", () => {
    expect(Object.isFrozen(ACCEPTED_PARTICIPATION_STATUSES)).toBe(true);
    expect(() => (ACCEPTED_PARTICIPATION_STATUSES as string[]).push("declined")).toThrow();
    expect(countsAsAcceptance("accepted")).toBe(true);
    expect(countsAsAcceptance("declined" as never)).toBe(false);
  });
});
