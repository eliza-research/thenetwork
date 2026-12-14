import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest browse events", () => {
  test("browse asks for solo events like find", () => {
    expect(soloConciergeRequest("find events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("browse events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("browse some fun events this weekend")).toEqual({ period: "this weekend" });
  });

  test("browsing with a person or for a job is not a solo ask", () => {
    expect(soloConciergeRequest("browse events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("browse a job tonight")).toBeUndefined();
  });
});
