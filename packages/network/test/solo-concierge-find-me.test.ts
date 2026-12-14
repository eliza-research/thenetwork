import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest find me", () => {
  test("find me reads like show me, with or without an adjective", () => {
    expect(soloConciergeRequest("show me some events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("find me some events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("find me some fun events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("find me things to do this weekend")).toEqual({ period: "this weekend" });
  });

  test("find me with a person or a job is not a solo request", () => {
    expect(soloConciergeRequest("find me some events with Sam tonight")).toBeUndefined();
    expect(soloConciergeRequest("find me a job tonight")).toBeUndefined();
  });
});
