import { describe, expect, test } from "vitest";
import { ACCEPTED_PARTICIPATION_STATUSES } from "../src/projector.ts";

describe("accepted participation statuses", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ACCEPTED_PARTICIPATION_STATUSES)).toBe(true);
  });
});
