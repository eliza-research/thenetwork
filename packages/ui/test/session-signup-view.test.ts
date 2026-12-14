import { afterEach, describe, expect, it, vi } from "vitest";
import { readSession } from "../src/api/join.ts";

const sessionAnswer = (signupView: unknown) => () =>
  Promise.resolve(
    new Response(
      JSON.stringify({ app: "peon", canJoin: true, phoneMasked: "••1234", membership: null, signupView, joinPrefill: { firstName: "Ada", viaAgent: false } }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("session signup view", () => {
  it("a whitespace-only signup view is no view at all", async () => {
    for (const signupView of ["   ", "\t\n "]) {
      vi.stubGlobal("fetch", sessionAnswer(signupView));
      expect(await readSession("receipt")).toEqual({ result: "MayJoin", account: "phone:••1234", reason: "NoBlock", peon: true });
    }
  });

  it("empty and non-string signup views are unchanged", async () => {
    for (const signupView of ["", undefined, null, 42]) {
      vi.stubGlobal("fetch", sessionAnswer(signupView));
      expect(await readSession()).toEqual({ result: "MayJoin", account: "phone:••1234", reason: "NoBlock", peon: true });
    }
  });

  it("a real signup view is kept exactly as sent, padding included", async () => {
    vi.stubGlobal("fetch", sessionAnswer(" view-1 "));
    expect(await readSession("receipt")).toEqual({
      result: "MayJoin",
      account: " view-1 ",
      reason: "NoBlock",
      signupView: " view-1 ",
      peon: true,
      joinPrefill: { firstName: "Ada", viaAgent: false },
    });
  });
});
