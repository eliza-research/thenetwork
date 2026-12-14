import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest suggest me", () => {
  test("suggest me and recommend me read like suggest and recommend", () => {
    expect(soloConciergeRequest("suggest some events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("suggest me some events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("recommend me some fun events this weekend")).toEqual({ period: "this weekend" });
  });

  test("suggest me with a person or a job is not a solo request", () => {
    expect(soloConciergeRequest("suggest me some events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("suggest me a job tonight")).toBeUndefined();
  });
});
