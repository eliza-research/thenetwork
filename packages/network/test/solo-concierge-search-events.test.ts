import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest search for events", () => {
  test("search for asks for solo events like find", () => {
    expect(soloConciergeRequest("find events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("search for events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("search for some fun events this weekend")).toEqual({ period: "this weekend" });
  });

  test("searching with a person or for a job is not a solo ask", () => {
    expect(soloConciergeRequest("search for events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("search for a job tonight")).toBeUndefined();
  });
});
