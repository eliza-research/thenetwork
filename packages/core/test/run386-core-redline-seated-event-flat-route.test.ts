import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-seated-event-flat-route", () => {
  test("core-redline-seated-event-flat-route", () => {
    expect(extractMemberRedLines([], ["seated_event"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["flat_route"]).lowWalking).toBe(true);
    expect(extractMemberRedLines([], ["low_walking"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowWalking).toBe(false);
  });
});
