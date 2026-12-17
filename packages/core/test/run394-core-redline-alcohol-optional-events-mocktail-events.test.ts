import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-alcohol-optional-events-mocktail-events", () => {
  test("core-redline-alcohol-optional-events-mocktail-events", () => {
    expect(extractMemberRedLines([], ["alcohol_optional_events"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["mocktail_events"]).alcoholOptional).toBe(true);
    expect(extractMemberRedLines([], ["alcohol_optional"]).alcoholOptional).toBe(true); expect(extractMemberRedLines([], ["not:alcohol_optional_events"]).alcoholOptional).toBe(false); expect(extractMemberRedLines([], ["coffee"]).alcoholOptional).toBe(false); expect(extractMemberRedLines([], ["alcohol_optional_events"]).strictSober).toBe(false);
  });
});
