// spec/browserJoin.md, "Join in the browser"
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSession } from "../src/api/join.ts";

const answerWith = (data: Record<string, unknown>) => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => data })));
};

const sessionWith = (app: unknown) => ({
  app, canJoin: true, phoneMasked: "(\u2022\u2022\u2022) \u2022\u2022\u2022-1234", signupView: "view-1", membership: null,
  joinPrefill: { firstName: "Ada", viaAgent: true },
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("session app reading", () => {
  it("a padded peon app reads as the Peon session it names, prefill included", async () => {
    answerWith(sessionWith(" peon "));
    const session = await readSession("receipt-1");
    expect(session.peon).toBe(true);
    expect(session.joinPrefill).toEqual({ firstName: "Ada", viaAgent: true });
  });

  it("tab and newline padding reads the same way", async () => {
    answerWith(sessionWith("\tpeon\n"));
    const session = await readSession("receipt-1");
    expect(session.peon).toBe(true);
    expect(session.joinPrefill).toEqual({ firstName: "Ada", viaAgent: true });
  });

  it("exact peon is unchanged", async () => {
    answerWith(sessionWith("peon"));
    const session = await readSession("receipt-1");
    expect(session.peon).toBe(true);
    expect(session.joinPrefill).toEqual({ firstName: "Ada", viaAgent: true });
  });

  it("another, blank or non-string app is not Peon and restores no prefill", async () => {
    for (const app of ["Peon", "peon app", "", "   ", undefined, 42]) {
      answerWith(sessionWith(app));
      const session = await readSession("receipt-1");
      expect(session.peon).toBeUndefined();
      expect(session.joinPrefill).toBeUndefined();
    }
  });
});
