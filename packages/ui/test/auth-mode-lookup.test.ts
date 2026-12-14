import { afterEach, describe, expect, it, vi } from "vitest";
import { readAuthLookup } from "../src/api/join.ts";

const modeAnswer = (mode: unknown) => () =>
  Promise.resolve(new Response(JSON.stringify({ mode }), { status: 200, headers: { "content-type": "application/json" } }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("auth mode lookup", () => {
  it("the two named modes read as themselves", async () => {
    vi.stubGlobal("fetch", modeAnswer("cloud"));
    expect(await readAuthLookup()).toBe("ModeCloud");
    vi.stubGlobal("fetch", modeAnswer("otp"));
    expect(await readAuthLookup()).toBe("ModeOtp");
  });

  it("an unnamed mode is a failed lookup, not text codes", async () => {
    for (const mode of ["sms", " cloud ", "CLOUD", "", undefined, null, 42, true, ["cloud"]]) {
      vi.stubGlobal("fetch", modeAnswer(mode));
      expect(await readAuthLookup()).toBe("LookupFailed");
    }
  });
});
