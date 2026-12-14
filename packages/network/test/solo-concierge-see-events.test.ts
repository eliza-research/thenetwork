import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest see events", () => {
  test("see asks for solo events like find", () => {
    expect(soloConciergeRequest("find events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("see events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("see some fun events this weekend")).toEqual({ period: "this weekend" });
  });

  test("seeing with a person or a job is not a solo ask", () => {
    expect(soloConciergeRequest("see events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("see a job tonight")).toBeUndefined();
  });
});
