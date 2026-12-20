import { afterEach, describe, expect, test, vi } from "vitest";
import { answerPhotoCheck } from "../src/api/photosCheck.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("answerPhotoCheck", () => {
  test("a state named like an Object member reads as invalid", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ state: "constructor" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )));
    const result = await answerPhotoCheck("token", 1, { answer: "send" }, [1]);
    expect(result.answer.kind).toBe("CheckInvalid");
  });

  test("a known state still reads as itself", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ state: "offered", text: "hi" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )));
    const result = await answerPhotoCheck("token", 1, { answer: "send" }, [1]);
    expect(result.answer.kind).toBe("CheckOffered");
    expect(result.text).toBe("hi");
  });
});
