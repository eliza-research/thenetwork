import { afterEach, describe, expect, it, vi } from "vitest";
import { startStepCode } from "../src/api/stepPages.ts";

const jsonAnswer = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); });

describe("step sign-in code request", () => {
  it("a blank token is omitted from the body", async () => {
    const fetchFn = vi.fn(async (_path: string, _init?: RequestInit) => jsonAnswer({}));
    vi.stubGlobal("fetch", fetchFn);
    await expect(startStepCode("+12125550101", "   ")).resolves.toEqual({ answer: "SignInAnswerOk" });
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({ phone: "+12125550101" });
  });
  it("a real token is sent trimmed", async () => {
    const fetchFn = vi.fn(async (_path: string, _init?: RequestInit) => jsonAnswer({}));
    vi.stubGlobal("fetch", fetchFn);
    await startStepCode("+12125550101", "  token-1  ");
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({ phone: "+12125550101", turnstileToken: "token-1" });
  });
});
