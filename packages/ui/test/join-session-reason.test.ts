import { afterEach, describe, expect, it, vi } from "vitest";
import { readSession } from "../src/api/join.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const sessionWithReason = (reason: string) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    canJoin: false, phoneMasked: "(•••) •••-0101", membership: null, reason,
  }), { status: 200, headers: { "content-type": "application/json" } })));
  return readSession();
};

describe("join session block reason", () => {
  it("a reason naming an inherited Object member is an unknown reason, not that member", async () => {
    for (const reason of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const answer = await sessionWithReason(reason);
      expect(answer.result).toBe("MayNotJoin");
      expect(answer.reason).toBe("OtherReason");
    }
  });

  it("a known reason still maps to its block reason", async () => {
    expect((await sessionWithReason("under_age")).reason).toBe("UnderAge");
    expect((await sessionWithReason("review")).reason).toBe("InReview");
  });
});
