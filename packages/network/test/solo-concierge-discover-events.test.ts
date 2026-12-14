import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest discover events", () => {
  test("discover asks for solo events like find", () => {
    expect(soloConciergeRequest("find events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("discover events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("discover some local events tomorrow")).toEqual({ period: "tomorrow" });
  });

  test("discovering with a person or for a job is not a solo ask", () => {
    expect(soloConciergeRequest("discover events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("discover a job tonight")).toBeUndefined();
  });
});
