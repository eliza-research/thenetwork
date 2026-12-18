import { afterEach, describe, expect, it, vi } from "vitest";
import { readStepSession } from "../src/api/stepPages.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const answer = (phoneMasked: unknown) => async () =>
  new Response(JSON.stringify({ phoneMasked }), { status: 200, headers: { "content-type": "application/json" } });

describe("readStepSession", () => {
  it("a blank masked phone is not a signed-in session", async () => {
    vi.stubGlobal("fetch", answer("   "));
    await expect(readStepSession()).resolves.toBe("SessionUnreadable");
    vi.stubGlobal("fetch", answer(""));
    await expect(readStepSession()).resolves.toBe("SessionUnreadable");
  });

  it("a masked phone still reads as signed in", async () => {
    vi.stubGlobal("fetch", answer("+1 \u2022\u2022\u2022-\u2022\u2022\u2022-0101"));
    await expect(readStepSession()).resolves.toBe("SessionSignedIn");
  });
});
