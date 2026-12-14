import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest any events", () => {
  test("any events reads like anything fun, period included", () => {
    expect(soloConciergeRequest("anything fun tonight?")?.period).toBe("tonight");
    expect(soloConciergeRequest("any events tonight?")?.period).toBe("tonight");
    expect(soloConciergeRequest("any fun events this weekend?")?.period).toBe("this weekend");
  });

  test("any events with a person or on a screen is not a solo ask", () => {
    expect(soloConciergeRequest("any events with Sam tonight?")).toBeUndefined();
    expect(soloConciergeRequest("any events on tv tonight?")).toBeUndefined();
  });
});
