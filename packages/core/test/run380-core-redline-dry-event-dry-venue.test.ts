import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-dry-event-dry-venue", () => {
  test("core-redline-dry-event-dry-venue", () => {
    expect(extractMemberRedLines([], ["dry_event"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["dry_venue"]).strictSober).toBe(true);
    expect(extractMemberRedLines([], ["strict_sober"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["coffee"]).strictSober).toBe(false);
  });
});
