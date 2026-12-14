import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest what's on", () => {
  test("what's on reads like what's happening, period included", () => {
    expect(soloConciergeRequest("what's happening tonight?")?.period).toBe("tonight");
    expect(soloConciergeRequest("what's on tonight?")?.period).toBe("tonight");
    expect(soloConciergeRequest("what is on this weekend?")?.period).toBe("this weekend");
  });

  test("what's on a screen or on your mind is not an events ask", () => {
    expect(soloConciergeRequest("what's on tv tonight?")).toBeUndefined();
    expect(soloConciergeRequest("what's on your mind?")).toBeUndefined();
  });
});
