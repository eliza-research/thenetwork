import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest explore events", () => {
  test("explore asks for solo events like find", () => {
    expect(soloConciergeRequest("find events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("explore events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("explore some fun events this weekend")).toEqual({ period: "this weekend" });
  });

  test("exploring with a person or for a job is not a solo ask", () => {
    expect(soloConciergeRequest("explore events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("explore a job tonight")).toBeUndefined();
  });
});
