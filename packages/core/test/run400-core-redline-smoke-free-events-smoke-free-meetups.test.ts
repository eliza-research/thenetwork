import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-smoke-free-events-smoke-free-meetups", () => {
  test("core-redline-smoke-free-events-smoke-free-meetups", () => {
    expect(extractMemberRedLines([], ["smoke_free_events"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["smoke_free_meetups"]).smokeFree).toBe(true);
    expect(extractMemberRedLines([], ["smoke_free"]).smokeFree).toBe(true); expect(extractMemberRedLines([], ["not:smoke_free_events"]).smokeFree).toBe(false); expect(extractMemberRedLines([], ["coffee"]).smokeFree).toBe(false); expect(extractMemberRedLines([], ["smoke_free_events"]).lowNoiseRequired).toBe(false);
  });
});
