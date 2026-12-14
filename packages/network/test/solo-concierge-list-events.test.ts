import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest list events", () => {
  test("list asks for solo events like show me", () => {
    expect(soloConciergeRequest("show me events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("list events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("list some fun events this weekend")).toEqual({ period: "this weekend" });
  });

  test("listing events with a person or a job is not a solo ask", () => {
    expect(soloConciergeRequest("list events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("list a job tonight")).toBeUndefined();
  });
});
