import { afterEach, describe, expect, it, vi } from "vitest";
import { readSession } from "../src/api/join.ts";

const jsonAnswer = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); });

describe("join session masked phone", () => {
  it("a blank masked phone is not a session", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ canJoin: true, phoneMasked: "   ", membership: null })));
    await expect(readSession()).resolves.toMatchObject({ result: "ReadFailed", account: "" });
  });
  it("a real masked phone still reads as may-join", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ canJoin: true, phoneMasked: "+1 \u2022\u2022\u2022-\u2022\u2022\u2022-0101", membership: null })));
    await expect(readSession()).resolves.toMatchObject({ result: "MayJoin" });
  });
});
