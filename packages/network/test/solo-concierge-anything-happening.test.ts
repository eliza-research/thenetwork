import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest anything happening", () => {
  test("anything happening asks like anything going on", () => {
    expect(soloConciergeRequest("anything going on tonight?")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("anything happening tonight?")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("anything happening this weekend?")).toEqual({ period: "this weekend" });
  });

  test("anything happening with a person or past the period is not a solo ask", () => {
    expect(soloConciergeRequest("anything happening with Sam tonight?")).toBeUndefined();
    expect(soloConciergeRequest("anything happening tomorrow morning?")).toBeUndefined();
  });
});
